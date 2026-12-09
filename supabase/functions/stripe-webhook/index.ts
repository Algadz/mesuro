// Stripe → licenses sync.
// Secrets: STRIPE_WEBHOOK_SECRET (required), RESEND_API_KEY (to email keys to new buyers).
// Events to subscribe: checkout.session.completed, customer.created, customer.updated,
//   customer.subscription.created, customer.subscription.updated, customer.subscription.deleted
//
// Migrated Lemon Squeezy customers keep their old key: their Stripe customer is linked to the
// license by email (or by a Lemon Squeezy id in the customer's metadata), then their subscription
// is linked through the customer. New buyers get a fresh key by email.
// Only Mesuro products / payment links are handled (the account also sells OnSketch).
// Anything that can't be matched is logged in public.stripe_events (note = 'unmatched').

import Stripe from "npm:stripe@17";
import { createClient } from "npm:@supabase/supabase-js@2";

const stripe = new Stripe("sk_unused", { httpClient: Stripe.createFetchHttpClient() });
const cryptoProvider = Stripe.createSubtleCryptoProvider();
const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);
const FROM = Deno.env.get("LICENSE_EMAIL_FROM") || "Mesuro <pro@mesu.ro>";

// This Stripe account also sells OnSketch, so only Mesuro objects are handled.
// Filled in once the migration tool has created the Mesuro products / we've made the Payment Links.
const MESURO_PRODUCTS: string[] = [];
const MESURO_PAYMENT_LINKS: string[] = [];
const isMesuroSub = (sub: any) =>
  (sub.items?.data ?? []).some((it: any) => MESURO_PRODUCTS.includes(
    typeof it.price?.product === "string" ? it.price.product : it.price?.product?.id));

function mapStatus(s: string) {
  if (["active", "trialing", "past_due"].includes(s)) return "active";
  if (s === "incomplete" || s === "paused") return "inactive";
  return "expired"; // canceled, unpaid, incomplete_expired
}

function periodEnd(sub: any): string | null {
  const t = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end;
  return t ? new Date(t * 1000).toISOString() : null;
}

function planOf(sub: any): string | null {
  const i = sub.items?.data?.[0]?.price?.recurring?.interval;
  return i === "year" ? "yearly" : i === "month" ? "monthly" : null;
}

const newKey = () => crypto.randomUUID().toUpperCase();

async function sendKeyEmail(to: string, key: string) {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) return "no RESEND_API_KEY";
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;line-height:1.5;color:#111">
<p>Thanks for subscribing to <strong>Mesuro Pro</strong>.</p>
<p>Your license key:</p>
<p style="font-family:ui-monospace,monospace;font-size:16px;background:#f3f4f6;padding:12px 14px;border-radius:8px;display:inline-block">${key}</p>
<p>To unlock Pro, open <a href="https://mesu.ro/app/">mesu.ro/app</a> and choose <strong>Enter key</strong> in the bottom bar (on a phone: Menu → Plan → Have a license key?).</p>
<p>You can use it on up to 5 devices. Keep this email: you'll need the key on each new device.</p>
<p>— Mesuro</p></div>`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "Idempotency-Key": `key-${key}` },
    body: JSON.stringify({ from: FROM, to: [to], subject: "Your Mesuro Pro license key", html,
      text: `Thanks for subscribing to Mesuro Pro.\n\nYour license key: ${key}\n\nOpen https://mesu.ro/app/ and choose "Enter key". You can use it on up to 5 devices.` }),
  });
  return res.ok ? "sent" : `resend HTTP ${res.status}`;
}

async function linkCustomer(cust: any): Promise<string> {
  if (!cust.email && !cust.metadata) return "no email";
  const already = await db.from("licenses").select("key").eq("stripe_customer_id", cust.id).limit(1);
  if (already.data?.length) return "already linked";
  // Lemon Squeezy ids the migration tool may have stored in metadata
  const lsIds = Object.values(cust.metadata || {}).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const q = db.from("licenses").select("key, email, ls_customer_id")
    .is("stripe_customer_id", null).eq("source", "lemonsqueezy");
  const { data } = await q;
  const match = (data ?? []).filter((r) =>
    (cust.email && r.email && r.email.toLowerCase() === String(cust.email).toLowerCase()) ||
    (r.ls_customer_id && lsIds.includes(Number(r.ls_customer_id))));
  if (!match.length) return "no license for customer";
  await db.from("licenses").update({ stripe_customer_id: cust.id }).in("key", match.map((m) => m.key));
  return `linked ${match.length}`;
}

async function syncSubscription(sub: any): Promise<string> {
  if (!isMesuroSub(sub)) return "ignored (not Mesuro)";
  const fields = { status: mapStatus(sub.status), current_period_end: periodEnd(sub), plan: planOf(sub) };
  const bySub = await db.from("licenses").update(fields).eq("stripe_subscription_id", sub.id).select("key");
  if (bySub.data?.length) return `updated ${bySub.data.length}`;
  // Migrated subscription: attach to the customer's not-yet-linked license (most recent first).
  const { data } = await db.from("licenses").select("key")
    .eq("stripe_customer_id", sub.customer).is("stripe_subscription_id", null)
    .order("created_at", { ascending: false }).limit(1);
  if (data?.length) {
    await db.from("licenses").update({ ...fields, stripe_subscription_id: sub.id }).eq("key", data[0].key);
    return "linked migrated subscription";
  }
  return "unmatched";
}

async function handleCheckout(session: any): Promise<string> {
  if (session.mode !== "subscription" || !session.subscription) return "ignored (not a subscription)";
  if (!MESURO_PAYMENT_LINKS.includes(session.payment_link)) return "ignored (not a Mesuro payment link)";
  const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
  const custId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  const existing = await db.from("licenses").select("key").eq("stripe_subscription_id", subId).maybeSingle();
  if (existing.data) return "already has a license";
  const email = session.customer_details?.email || session.customer_email;
  const key = newKey();
  const { error } = await db.from("licenses").insert({
    key, source: "stripe", status: "active", email, name: session.customer_details?.name ?? null,
    stripe_customer_id: custId, stripe_subscription_id: subId,
  });
  if (error) throw new Error(error.message);
  const mail = email ? await sendKeyEmail(email, key) : "no email";
  return `new license, email ${mail}`;
}

Deno.serve(async (req) => {
  const sig = req.headers.get("stripe-signature");
  const secret = Deno.env.get("STRIPE_WEBHOOK_SECRET");
  if (!sig || !secret) return new Response("missing signature", { status: 400 });
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(await req.text(), sig, secret, undefined, cryptoProvider);
  } catch {
    return new Response("bad signature", { status: 400 });
  }

  const obj: any = event.data.object;
  const seen = await db.from("stripe_events").insert({ id: event.id, type: event.type, object_id: obj?.id ?? null });
  if (seen.error?.code === "23505") return new Response("duplicate", { status: 200 });

  let note = "ignored";
  try {
    switch (event.type) {
      case "checkout.session.completed": note = await handleCheckout(obj); break;
      case "customer.created":
      case "customer.updated": note = await linkCustomer(obj); break;
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": note = await syncSubscription(obj); break;
    }
  } catch (e) {
    await db.from("stripe_events").delete().eq("id", event.id); // let Stripe retry
    console.error(e);
    return new Response("error", { status: 500 });
  }
  await db.from("stripe_events").update({ note }).eq("id", event.id);
  return new Response(JSON.stringify({ received: true, note }), { headers: { "Content-Type": "application/json" } });
});
