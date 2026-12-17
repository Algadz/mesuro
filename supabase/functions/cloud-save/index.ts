// Saves a measurement project to the signed-in user's account and keeps only the newest ones:
// 3 for free accounts (deleted 30 days after their last change, see cloud-purge),
// 100 for Pro (account subscription, or an active license key sent along).
// POST /cloud-save          { id, name, pages, measurements, thumb, project, license_key? }
// POST /cloud-save/delete   { id }
// POST /cloud-save/rename   { id, name }
// POST /cloud-save/delete-account { confirm: "DELETE" }  removes saved files, saved rows and the account
// Reading is done by the client directly (RLS on cloud_projects + the user's folder in the bucket).

import { createClient } from "npm:@supabase/supabase-js@2";

const FREE_LIMIT = 3;
const PRO_LIMIT = 100;
const MAX_BYTES = 25 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_ORIGINS = ["https://mesu.ro", "https://www.mesu.ro"];

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

function cors(origin: string | null) {
  const ok = origin && (ALLOWED_ORIGINS.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin));
  return {
    "Access-Control-Allow-Origin": ok ? origin! : "https://mesu.ro",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Vary": "Origin",
  };
}
const json = (d: unknown, s: number, o: string | null) =>
  new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", ...cors(o) } });

async function isPro(uid: string, licenseKey: string): Promise<boolean> {
  // same rule as my_plan(): any active license linked to the account
  const { data } = await db.from("licenses").select("stripe_subscription_id, ls_subscription_id, current_period_end")
    .eq("user_id", uid).eq("status", "active");
  const now = Date.now();
  if (data?.some((l) => l.stripe_subscription_id || !l.ls_subscription_id ||
      (l.current_period_end && new Date(l.current_period_end).getTime() > now))) return true;
  if (licenseKey) {
    const { data: k } = await db.from("licenses").select("status").eq("key", licenseKey).maybeSingle();
    if (k?.status === "active") return true;
  }
  return false;
}

async function trim(uid: string, limit: number) {
  const { data } = await db.from("cloud_projects").select("id, storage_path")
    .eq("user_id", uid).order("updated_at", { ascending: false }).range(limit, limit + 500);
  if (!data?.length) return 0;
  await db.storage.from("projects").remove(data.map((r) => r.storage_path));
  await db.from("cloud_projects").delete().in("id", data.map((r) => r.id));
  return data.length;
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405, origin);

  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await db.auth.getUser(jwt);
  const uid = u?.user?.id;
  if (!uid) return json({ error: "sign_in_required" }, 401, origin);

  const raw = await req.text();
  if (raw.length > MAX_BYTES) return json({ error: "too_large" }, 413, origin);
  let body: any;
  try { body = JSON.parse(raw); } catch { return json({ error: "bad_json" }, 400, origin); }
  const route = new URL(req.url).pathname;

  if (route.endsWith("/delete-account")) {
    if (body.confirm !== "DELETE") return json({ error: "confirm_required" }, 400, origin);
    try {
      for (let i = 0; i < 20; i++) {                      // the user's folder, 1000 files at a time
        const { data: files } = await db.storage.from("projects").list(uid, { limit: 1000 });
        if (!files?.length) break;
        await db.storage.from("projects").remove(files.map((f) => `${uid}/${f.name}`));
        if (files.length < 1000) break;
      }
      // cloud_projects rows cascade; licenses keep their billing record with user_id set to null
      const { error } = await db.auth.admin.deleteUser(uid);
      if (error) throw error;
      return json({ ok: true }, 200, origin);
    } catch (e) {
      console.error(e);
      return json({ error: "server_error" }, 500, origin);
    }
  }

  const id = String(body.id || "");
  if (!UUID.test(id)) return json({ error: "bad_id" }, 400, origin);
  const path = `${uid}/${id}.json`;

  try {
    if (route.endsWith("/rename")) {
      const name = String(body.name || "").trim().slice(0, 120);
      if (!name) return json({ error: "bad_name" }, 400, origin);
      const { error } = await db.from("cloud_projects").update({ name }).eq("id", id).eq("user_id", uid);
      if (error) throw error;
      return json({ ok: true }, 200, origin);
    }
    if (route.endsWith("/delete")) {
      await db.storage.from("projects").remove([path]);
      await db.from("cloud_projects").delete().eq("id", id).eq("user_id", uid);
      return json({ ok: true }, 200, origin);
    }

    const project = body.project;
    if (!project || project.format !== "mesu" || !Array.isArray(project.pages)) {
      return json({ error: "bad_project" }, 400, origin);
    }
    // Don't let one user overwrite another user's project id.
    const { data: owner } = await db.from("cloud_projects").select("user_id").eq("id", id).maybeSingle();
    if (owner && owner.user_id !== uid) return json({ error: "bad_id" }, 400, origin);

    const file = JSON.stringify(project);
    const up = await db.storage.from("projects").upload(path, new Blob([file], { type: "application/json" }), {
      upsert: true, contentType: "application/json",
    });
    if (up.error) throw up.error;

    const pro = await isPro(uid, String(body.license_key || ""));
    const thumb = typeof body.thumb === "string" && body.thumb.startsWith("data:image/") && body.thumb.length < 60000
      ? body.thumb : null;
    const { error } = await db.from("cloud_projects").upsert({
      id, user_id: uid, storage_path: path, thumb, pro_at_save: pro,
      name: String(body.name || "Untitled").slice(0, 120),
      page_count: project.pages.length,
      measurement_count: Number(body.measurements) || 0,
      size_bytes: file.length,
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" });
    if (error) throw error;

    const limit = pro ? PRO_LIMIT : FREE_LIMIT;
    const removed = await trim(uid, limit);
    return json({ ok: true, limit, pro, removed }, 200, origin);
  } catch (e) {
    console.error(e);
    return json({ error: "server_error" }, 500, origin);
  }
});
