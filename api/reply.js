// Guest reply link.
// GET  /api/reply?r=<run>&g=<guest>&t=<token>   what we have on record for this guest
// POST /api/reply { r, g, t, text }              the guest's answer, in their own words
import { json } from "../lib/http.js";
import { hasMail } from "../lib/mail.js";
import { hasStore } from "../lib/store.js";
import { guestStatus, webReply } from "../lib/live.js";

const down = () => json({ ok: false, error: "RSVPs aren't open right now. Please try again later." }, 503);

export async function GET(request) {
  if (!hasMail() || !hasStore()) return down();
  const q = new URL(request.url).searchParams;
  const out = await guestStatus(q.get("r"), q.get("g"), q.get("t"));
  return json(out, out.ok ? 200 : 404);
}

export async function POST(request) {
  if (!hasMail() || !hasStore()) return down();
  const body = await request.json().catch(() => null);
  if (!body) return json({ ok: false, error: "Something went wrong. Please try again." }, 400);
  try {
    const out = await webReply(body.r, body.g, body.t, body.text);
    return json(out, out.ok ? 200 : 400);
  } catch (err) {
    return json({ ok: false, error: String(err?.message || err) }, 500);
  }
}
