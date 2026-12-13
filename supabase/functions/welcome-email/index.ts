// Sends one welcome email to each new account.
// Called by a trigger on auth.users (pg_net) with { user_id }. Safe to call twice:
// it only sends for accounts created in the last 30 minutes, and once per account (welcome_emails table).
// Needs the RESEND_API_KEY secret.

import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function html() {
  const btn = (href: string, label: string) =>
    `<a href="${href}" style="display:inline-block;background:#0F7A5C;color:#fff;text-decoration:none;font-weight:600;padding:11px 20px;border-radius:9px">${label}</a>`;
  return `<!doctype html><html><body style="margin:0;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1b2028">
<div style="max-width:520px;margin:0 auto;padding:32px 20px">
<div style="background:#fff;border:1px solid #e4e8ee;border-radius:14px;padding:28px 26px">
<p style="font-size:20px;font-weight:700;margin:0 0 12px">Welcome to Mesuro</p>
<p style="font-size:15px;line-height:1.55;margin:0 0 14px">Your free account is ready. Here is what it gives you:</p>
<ul style="font-size:15px;line-height:1.7;margin:0 0 18px;padding-left:20px">
<li><strong>20 more free measurements</strong>, on top of the first 10.</li>
<li><strong>Your last 3 measurements saved</strong> to your account, so you can reopen and change them on any device.</li>
</ul>
<p style="margin:0 0 22px">${btn("https://mesu.ro/app/?from=welcome", "Open Mesuro")}</p>
<p style="font-size:14px;line-height:1.55;color:#4a525d;margin:0 0 10px">Your saved measurements, plan and settings are on your <a href="https://mesu.ro/account/" style="color:#0F7A5C">account page</a>.</p>
<p style="font-size:14px;line-height:1.55;color:#4a525d;margin:0">Need more? <a href="https://mesu.ro/pricing/" style="color:#0F7A5C">Mesuro Pro</a> gives unlimited measurements and keeps your last 100, for $29/year.</p>
</div>
<p style="font-size:12px;color:#69727e;line-height:1.5;margin:16px 4px 0">You get this email once, because you created a Mesuro account. Questions? Just reply. Mesuro, Lausanne, Switzerland · <a href="https://mesu.ro/privacy/" style="color:#69727e">Privacy</a></p>
</div></body></html>`;
}
const text = `Welcome to Mesuro

Your free account is ready:
- 20 more free measurements, on top of the first 10.
- Your last 3 measurements saved to your account, so you can reopen and change them on any device.

Open Mesuro: https://mesu.ro/app/?from=welcome
Your account: https://mesu.ro/account/
Mesuro Pro gives unlimited measurements and keeps your last 100, for $29/year: https://mesu.ro/pricing/

You get this email once, because you created a Mesuro account. Questions? Just reply.`;

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method_not_allowed", { status: 405 });
  let body: any;
  try { body = await req.json(); } catch { return new Response("bad_json", { status: 400 }); }
  const uid = String(body?.user_id || "");
  if (!UUID.test(uid)) return new Response("bad_id", { status: 400 });

  const { data: u } = await db.auth.admin.getUserById(uid);
  const user = u?.user;
  if (!user?.email) return new Response("no_user", { status: 404 });
  if (Date.now() - new Date(user.created_at).getTime() > 30 * 60 * 1000) return new Response("too_old", { status: 200 });

  // claim it first so two calls can't both send
  const { error: claim } = await db.from("welcome_emails").insert({ user_id: uid });
  if (claim) return new Response("already_sent", { status: 200 });

  const key = Deno.env.get("RESEND_API_KEY");
  if (!key) { console.error("RESEND_API_KEY missing"); await db.from("welcome_emails").delete().eq("user_id", uid); return new Response("not_configured", { status: 503 }); }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `welcome-${uid}` },
    body: JSON.stringify({
      from: "Mesuro <hello@mesu.ro>", reply_to: "hello@mesu.ro", to: [user.email],
      subject: "Welcome to Mesuro", html: html(), text,
    }),
  });
  if (!res.ok) {
    console.error("resend", res.status, await res.text());
    await db.from("welcome_emails").delete().eq("user_id", uid);
    return new Response("send_failed", { status: 502 });
  }
  await db.from("welcome_emails").update({ sent_at: new Date().toISOString() }).eq("user_id", uid);
  return new Response("sent", { status: 200 });
});
