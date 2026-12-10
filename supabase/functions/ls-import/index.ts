// One-off (re-runnable) import of Lemon Squeezy license keys + subscriptions into public.licenses.
// Needs the LS_API_KEY secret. Called with header x-admin-token (its SHA-256 is in public.admin_tokens).
// Returns counts only — no customer data in the response.

import { createClient } from "npm:@supabase/supabase-js@2";

const STORE_ID = 350420;
const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

async function sha256(s: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchAll(resource: string, apiKey: string) {
  const rows: any[] = [];
  let url: string | null =
    `https://api.lemonsqueezy.com/v1/${resource}?filter[store_id]=${STORE_ID}&page[size]=100`;
  while (url) {
    const res = await fetch(url, {
      headers: { Accept: "application/vnd.api+json", Authorization: `Bearer ${apiKey}` },
    });
    if (!res.ok) throw new Error(`${resource}: HTTP ${res.status}`);
    const body = await res.json();
    rows.push(...body.data.map((d: any) => ({ id: Number(d.id), ...d.attributes })));
    url = body.links?.next || null;
  }
  return rows;
}

Deno.serve(async (req) => {
  const token = req.headers.get("x-admin-token") || "";
  const { data: ok } = await db.from("admin_tokens").select("hash").eq("hash", await sha256(token)).maybeSingle();
  if (!token || !ok) return new Response("forbidden", { status: 403 });

  if (Date.now() >= Date.parse("2027-04-01T00:00:00Z")) {
    return new Response(JSON.stringify({ skipped: "Lemon Squeezy is closed" }), { headers: { "Content-Type": "application/json" } });
  }
  const apiKey = Deno.env.get("LS_API_KEY");
  if (!apiKey) return new Response(JSON.stringify({ error: "LS_API_KEY secret is not set" }), { status: 500 });

  try {
    const [keys, subs] = await Promise.all([fetchAll("license-keys", apiKey), fetchAll("subscriptions", apiKey)]);
    const subByOrder = new Map(subs.map((s) => [Number(s.order_id), s]));

    const rows = keys.map((k) => {
      const sub = subByOrder.get(Number(k.order_id));
      const name = (sub?.variant_name || sub?.product_name || "").toLowerCase();
      return {
        key: k.key,
        source: "lemonsqueezy",
        status: k.status,
        email: k.user_email,
        name: k.user_name,
        plan: name.includes("year") ? "yearly" : name.includes("month") ? "monthly" : null,
        activation_limit: k.activation_limit ?? 5,
        ls_license_id: k.id,
        ls_customer_id: k.customer_id,
        ls_order_id: k.order_id,
        ls_subscription_id: sub?.id ?? null,
        current_period_end: sub?.renews_at ?? sub?.ends_at ?? k.expires_at ?? null,
        ls_checked_at: new Date().toISOString(),
      };
    });

    // Never overwrite rows already billed by Stripe.
    const { data: stripeRows } = await db.from("licenses").select("key").not("stripe_subscription_id", "is", null);
    const skip = new Set((stripeRows ?? []).map((r) => r.key));
    const toWrite = rows.filter((r) => !skip.has(r.key));
    for (let i = 0; i < toWrite.length; i += 200) {
      const { error } = await db.from("licenses").upsert(toWrite.slice(i, i + 200), { onConflict: "key" });
      if (error) throw new Error(error.message);
    }

    const byStatus: Record<string, number> = {};
    for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    const subStatus: Record<string, number> = {};
    for (const s of subs) subStatus[s.status] = (subStatus[s.status] ?? 0) + 1;
    const paypal = subs.filter((s) => s.payment_processor === "paypal" && ["active", "on_trial", "past_due"].includes(s.status)).length;

    return new Response(JSON.stringify({
      license_keys: rows.length, imported: toWrite.length, skipped_stripe: rows.length - toWrite.length,
      license_status: byStatus, subscriptions: subs.length, subscription_status: subStatus,
      active_paypal_subscriptions: paypal,
    }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message) }), { status: 500 });
  }
});
