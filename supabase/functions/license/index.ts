// Mesuro license API — replaces api.lemonsqueezy.com/v1/licenses/*.
// Routes: POST /license/activate | /license/validate | /license/deactivate
// Body (form or JSON): license_key, instance_name?, instance_id?
// Responses keep Lemon Squeezy's shape (activated / valid / license_key / instance / meta.store_id)
// so the app only needs a new base URL.
//
// Source of truth:
//  - Licenses whose subscription lives in Stripe: this database (kept current by stripe-webhook).
//  - Licenses still billed by Lemon Squeezy: Lemon Squeezy's public validate endpoint, cached here,
//    until LS shuts down on 2027-03-31. If LS can't be reached, the cached row is used.
//  - After the shutdown, a key whose subscription never moved to Stripe (e.g. PayPal) stays valid
//    until the end of its last paid period (refreshed daily by ls-import until then), then expires.
//    Keys without a subscription (one-time purchases) and keys marked lifetime stay valid.

import { createClient } from "npm:@supabase/supabase-js@2";

const STORE_ID = 350420;
const LS_SHUTDOWN = Date.parse("2027-04-01T00:00:00Z");
const LS_RECHECK_MS = 6 * 60 * 60 * 1000;
const ALLOWED_ORIGINS = ["https://mesu.ro", "https://www.mesu.ro"];

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

function cors(origin: string | null) {
  const ok = origin && (ALLOWED_ORIGINS.includes(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return {
    "Access-Control-Allow-Origin": ok ? origin! : "https://mesu.ro",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data: unknown, status: number, origin: string | null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors(origin) },
  });
}

async function readBody(req: Request): Promise<Record<string, string>> {
  const type = req.headers.get("content-type") || "";
  if (type.includes("application/json")) return await req.json().catch(() => ({}));
  const text = await req.text();
  return Object.fromEntries(new URLSearchParams(text));
}

type License = {
  key: string; status: string; email: string | null; name: string | null;
  activation_limit: number; stripe_subscription_id: string | null;
  ls_checked_at: string | null; current_period_end: string | null; source: string;
  ls_subscription_id: number | null; lifetime: boolean;
};

const GRACE_MS = 3 * 24 * 60 * 60 * 1000;
function effectiveStatus(lic: License): string {
  if (lic.lifetime) return "active";
  if (lic.stripe_subscription_id) return lic.status;            // kept current by stripe-webhook
  if (Date.now() >= LS_SHUTDOWN && lic.ls_subscription_id && lic.status === "active") {
    const end = lic.current_period_end ? Date.parse(lic.current_period_end) : 0;
    if (end + GRACE_MS < Date.now()) return "expired";          // last paid period is over
  }
  return lic.status;
}

// Ask Lemon Squeezy about a key (no instance, so no activation slot is used) and cache it.
async function refreshFromLemonSqueezy(key: string): Promise<"ok" | "unknown" | "unreachable"> {
  let data: any;
  try {
    const res = await fetch("https://api.lemonsqueezy.com/v1/licenses/validate", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: "license_key=" + encodeURIComponent(key),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status >= 500) return "unreachable";
    data = await res.json();
  } catch {
    return "unreachable";
  }
  const lk = data?.license_key;
  if (!lk || data?.meta?.store_id !== STORE_ID) return "unknown";
  const { error } = await db.from("licenses").upsert({
    key,
    source: "lemonsqueezy",
    status: lk.status,
    email: data.meta?.customer_email ?? null,
    name: data.meta?.customer_name ?? null,
    activation_limit: lk.activation_limit ?? 5,
    ls_license_id: lk.id ?? null,
    ls_customer_id: data.meta?.customer_id ?? null,
    ls_order_id: data.meta?.order_id ?? null,
    ls_checked_at: new Date().toISOString(),
  }, { onConflict: "key" });
  if (error) console.error("upsert failed", error.message);
  return "ok";
}

async function getLicense(key: string): Promise<{ lic: License | null; lsUnreachable: boolean }> {
  let lsUnreachable = false;
  const load = async () =>
    (await db.from("licenses").select("*").eq("key", key).maybeSingle()).data as License | null;
  let lic = await load();
  const billedByStripe = !!lic?.stripe_subscription_id;
  const lsAlive = Date.now() < LS_SHUTDOWN;
  const stale = !lic?.ls_checked_at || Date.now() - Date.parse(lic.ls_checked_at) > LS_RECHECK_MS;
  if (!billedByStripe && lsAlive && (!lic || (lic.source === "lemonsqueezy" && stale))) {
    const r = await refreshFromLemonSqueezy(key);
    if (r === "ok") lic = await load();
    if (r === "unreachable") lsUnreachable = true;
  }
  return { lic, lsUnreachable };
}

function licenseOut(lic: License) {
  return {
    status: effectiveStatus(lic),
    key: lic.key,
    activation_limit: lic.activation_limit,
    expires_at: lic.current_period_end,
  };
}
const meta = (lic: License) => ({
  store_id: STORE_ID,
  customer_name: lic.name,
  customer_email: lic.email,
});

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, origin);

  const action = new URL(req.url).pathname.split("/").filter(Boolean).pop();
  const body = await readBody(req);
  const key = String(body.license_key || "").trim();
  if (!key || key.length > 100) return json({ error: "license_key is required." }, 400, origin);

  try {
    if (action === "deactivate") {
      const inst = String(body.instance_id || "");
      const { count } = await db.from("license_activations")
        .delete({ count: "exact" }).eq("license_key", key).eq("id", inst);
      return json({ deactivated: (count ?? 0) > 0, error: null }, 200, origin);
    }

    const { lic, lsUnreachable } = await getLicense(key);
    if (!lic && lsUnreachable) {
      return json({ error: "Could not reach the license server, try again shortly." }, 503, origin);
    }
    if (!lic) {
      return json({ activated: false, valid: false, error: "license_key not found.", license_key: null, meta: null }, 404, origin);
    }
    if (effectiveStatus(lic) !== "active") {
      return json({
        activated: false, valid: false, error: `This license key is ${effectiveStatus(lic)}.`,
        license_key: licenseOut(lic), meta: meta(lic),
      }, 400, origin);
    }

    if (action === "activate") {
      const { count } = await db.from("license_activations")
        .select("id", { count: "exact", head: true }).eq("license_key", key);
      if ((count ?? 0) >= lic.activation_limit) {
        return json({
          activated: false, error: "This license key has reached the activation limit.",
          license_key: licenseOut(lic), meta: meta(lic),
        }, 400, origin);
      }
      const { data: inst, error } = await db.from("license_activations")
        .insert({ license_key: key, instance_name: String(body.instance_name || "").slice(0, 100) || null })
        .select("id, instance_name, created_at").single();
      if (error) throw error;
      return json({
        activated: true, error: null, license_key: licenseOut(lic),
        instance: { id: inst.id, name: inst.instance_name, created_at: inst.created_at },
        meta: meta(lic),
      }, 200, origin);
    }

    if (action === "validate") {
      // Unknown instance ids (e.g. old Lemon Squeezy ones) don't fail validation; the key decides.
      const inst = String(body.instance_id || "");
      let instance = null;
      if (/^[0-9a-f-]{36}$/i.test(inst)) {
        const { data } = await db.from("license_activations")
          .select("id, instance_name, created_at").eq("license_key", key).eq("id", inst).maybeSingle();
        if (data) instance = { id: data.id, name: data.instance_name, created_at: data.created_at };
      }
      return json({ valid: true, error: null, license_key: licenseOut(lic), instance, meta: meta(lic) }, 200, origin);
    }

    return json({ error: "not_found" }, 404, origin);
  } catch (e) {
    console.error(e);
    return json({ error: "server_error" }, 500, origin);
  }
});
