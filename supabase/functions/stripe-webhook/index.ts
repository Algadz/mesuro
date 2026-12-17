// Stripe → licenses sync.
// Secret: STRIPE_WEBHOOK_SECRET.
// Events to subscribe: checkout.session.completed, customer.created, customer.updated,
//   customer.subscription.created, customer.subscription.updated, customer.subscription.deleted
//
// Migrated Lemon Squeezy customers keep their old key: their Stripe customer is linked to the
// license by email (or by a Lemon Squeezy id in the customer's metadata), then their subscription
// is linked through the customer. New buyers have signed in first: the Payment Link carries their
// Supabase user id as client_reference_id, and Pro is attached to their account (no key).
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

// This Stripe account also sells OnSketch, so only Mesuro objects are handled.
// Filled in once the migration tool has created the Mesuro products / we've made the Payment Links.
const MESURO_PRODUCTS: string[] = [
  "prod_VmnL87sDnQj6vC",                                  // Mesuro Pro ($29/year, new customers)
  "ls-1037992-5a14b50d-97e9-49d6-b2ab-2cac5f46cad9",      // Mesuro Pro — Yearly (migrated)
  "ls-1037980-64f4944d-2536-4fde-912d-9bd4724a89e4",      // Mesuro Pro — Monthly (migrated)
];
const MESURO_PAYMENT_LINKS: string[] = [
  "plink_1UlDy3CpGCprm2fEhxxjNewU",   // $29/year, VAT included (current)
  "plink_1UlDnGCpGCprm2fEMvyn06ly",   // first link, VAT on top (retired)
];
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

const newKey = () => "acct_" + crypto.randomUUID(); // internal id, never shown to customers
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function linkCustomer(cust: any): Promise<string> {
  if (!cust.email && !cust.metadata) return "no email";
  const already = await db.from("licenses").select("key").eq("stripe_customer_id", cust.id).limit(1);
  if (already.data?.length) return "already linked";
  // Lemon Squeezy ids the migration tool may have stored in metadata
  const lsIds = Object.values(cust.metadata || {}).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const q = db.from("licenses").select("key, email, ls_customer_id")
    .is("stripe_customer_id", null).eq("source", "lemonsqueezy").not("ls_subscription_id", "is", null);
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
  // Often arrives a moment before checkout.session.completed: keep the details for handleCheckout.
  await db.from("stripe_pending_subs").upsert({ subscription_id: sub.id, ...fields, updated_at: new Date().toISOString() });
  // the checkout may have been handled in the same instant: apply to it if it exists by now
  const late = await db.from("licenses").update({ plan: fields.plan, current_period_end: fields.current_period_end })
    .eq("stripe_subscription_id", sub.id).select("key");
  if (late.data?.length) { await db.from("stripe_pending_subs").delete().eq("subscription_id", sub.id); return "applied to license created meanwhile"; }
  return "pending (waiting for checkout)";
}

async function handleCheckout(session: any): Promise<string> {
  if (session.mode !== "subscription" || !session.subscription) return "ignored (not a subscription)";
  if (!MESURO_PAYMENT_LINKS.includes(session.payment_link)) return "ignored (not a Mesuro payment link)";
  const subId = typeof session.subscription === "string" ? session.subscription : session.subscription.id;
  const custId = typeof session.customer === "string" ? session.customer : session.customer?.id;
  const existing = await db.from("licenses").select("key").eq("stripe_subscription_id", subId).maybeSingle();
  if (existing.data) return "already has a license";
  const email = session.customer_details?.email || session.customer_email;
  const ref = String(session.client_reference_id || "");
  // subscription details that arrived before this checkout (plan, renewal date, status)
  const { data: pending } = await db.from("stripe_pending_subs").select("plan, current_period_end")
    .eq("subscription_id", subId).maybeSingle();
  const row = {
    key: newKey(), source: "stripe", status: "active", // a completed checkout is paid
    email, name: session.customer_details?.name ?? null,
    plan: pending?.plan ?? null, current_period_end: pending?.current_period_end ?? null,
    stripe_customer_id: custId, stripe_subscription_id: subId, user_id: UUID.test(ref) ? ref : null,
  };
  let { error } = await db.from("licenses").insert(row);
  if (error?.code === "23503") { // unknown user id: keep it unclaimed, my_plan() links it by email
    ({ error } = await db.from("licenses").insert({ ...row, user_id: null }));
  }
  if (error) throw new Error(error.message);
  if (pending) await db.from("stripe_pending_subs").delete().eq("subscription_id", subId);
  // A new buyer is not a migrated subscriber: undo any email-based link made by customer.created.
  await db.from("licenses").update({ stripe_customer_id: null })
    .eq("stripe_customer_id", custId).eq("source", "lemonsqueezy").is("stripe_subscription_id", null);
  return row.user_id ? "pro attached to account" : "pro saved, waiting for sign-in with " + (email ? "that email" : "no email");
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
