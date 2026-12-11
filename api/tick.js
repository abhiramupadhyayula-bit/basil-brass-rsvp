// GET /api/tick - the scheduler. Call it every minute (cron-job.org, or Vercel Cron on a Pro plan).
// Each call reads new guest replies, sends reminders that are due, and closes any RSVP window that has run out.
// If CRON_SECRET is set, the call must carry it: header "Authorization: Bearer <secret>" or ?key=<secret>.
import { json } from "../lib/http.js";
import { hasMail } from "../lib/mail.js";
import { hasStore } from "../lib/store.js";
import { tick } from "../lib/live.js";

async function handle(request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const url = new URL(request.url);
    const given = url.searchParams.get("key") || (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (given !== secret) return json({ ok: false, errors: ["Not authorised."] }, 401);
  }
  if (!hasMail() || !hasStore()) return json({ ok: false, errors: ["Email or storage is not configured."] }, 503);
  try {
    return json({ ok: true, at: new Date().toISOString(), ...(await tick()) });
  } catch (err) {
    return json({ ok: false, errors: [String(err?.message || err)] }, 500);
  }
}

export const GET = handle;
export const POST = handle;
