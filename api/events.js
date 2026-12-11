// The live system.
// POST /api/events        upload the event workbook -> guests are emailed for real, the RSVP window starts
// GET  /api/events?id=... where that event stands now (also moves it forward: reads replies, sends due emails)
import { parseWorkbook } from "../lib/parse.js";
import { json, readInput } from "../lib/http.js";
import { hasMail } from "../lib/mail.js";
import { hasStore } from "../lib/store.js";
import { startEvent, reportFileError, tick, loadRun, publicView } from "../lib/live.js";

function notConfigured() {
  const missing = [];
  if (!hasMail()) missing.push("an email sender (BREVO_API_KEY + MAIL_FROM, or GMAIL_USER + GMAIL_APP_PASSWORD)");
  if (!hasStore()) missing.push("a Redis store (KV_REST_API_URL / KV_REST_API_TOKEN or UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN)");
  return missing.length
    ? json({ ok: false, errors: [`The server is not set up to send email yet. Missing: ${missing.join("; ")}.`] }, 503)
    : null;
}

export async function POST(request) {
  const nc = notConfigured();
  if (nc) return nc;
  try {
    const input = await readInput(request);
    if (input.inputError) return json({ ok: false, errors: [input.inputError], guest_emails_sent: 0 }, 400);

    const parsed = parseWorkbook(input.buffer);
    if (parsed.errors.length) {
      // Nothing goes to guests. The host is told what is wrong, by email when there is a host email.
      const { note, delivered } = await reportFileError(parsed.event, parsed.errors);
      return json({
        ok: false,
        errors: parsed.errors,
        warnings: parsed.warnings,
        host_notified: delivered,
        emails: note.to ? [note] : [],
        guest_emails_sent: 0,
        ...(delivered ? {} : { message: "There is no valid host email, so this error is shown here instead of being emailed." }),
      }, 400);
    }

    const run = await startEvent(parsed, Date.now(), process.env.APP_URL || new URL(request.url).origin);
    return json(publicView(run));
  } catch (err) {
    return json({ ok: false, errors: ["Something went wrong while starting the event: " + (err?.message || err)] }, 500);
  }
}

export async function GET(request) {
  const nc = notConfigured();
  if (nc) return nc;
  const id = new URL(request.url).searchParams.get("id");
  if (!id) return json({ ok: false, errors: ["Add ?id=<run id> to see an event."] }, 400);
  try { await tick(); } catch { /* the scheduler will try again */ }
  const run = await loadRun(id);
  if (!run) return json({ ok: false, errors: [`No event found with id ${id}.`] }, 404);
  return json(publicView(run));
}
