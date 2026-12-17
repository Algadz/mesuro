// Deletes free accounts' saved measurements 30 days after their last change (files + rows).
// Called once a day by pg_cron. Safe to call by anyone: it only applies the retention rule
// (public.free_expired_projects decides what has expired; Pro saves are never touched).

import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method_not_allowed", { status: 405 });
  let removed = 0;
  try {
    for (let round = 0; round < 20; round++) {
      const { data, error } = await db.rpc("free_expired_projects", { p_limit: 500 });
      if (error) throw error;
      if (!data?.length) break;
      const paths = data.map((r: any) => r.storage_path).filter(Boolean);
      if (paths.length) {
        const { error: se } = await db.storage.from("projects").remove(paths);
        if (se) throw se;
      }
      const { error: de } = await db.from("cloud_projects").delete().in("id", data.map((r: any) => r.id));
      if (de) throw de;
      removed += data.length;
      if (data.length < 500) break;
    }
    return new Response(JSON.stringify({ ok: true, removed }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ ok: false, removed }), { status: 500, headers: { "Content-Type": "application/json" } });
  }
});
