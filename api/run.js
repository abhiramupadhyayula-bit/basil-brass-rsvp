// POST /api/run  - SIMULATOR: runs a whole event in one request from typed-in replies (for testing the rules).
// The live system that really emails guests is POST /api/events.
import { parseWorkbook } from "../lib/parse.js";
import { runEvent, errorEmail } from "../lib/engine.js";
import { json, readInput, normaliseReplies } from "../lib/http.js";

export async function POST(request) {
  try {
    const input = await readInput(request);
    if (input.inputError) return json({ ok: false, errors: [input.inputError], emails: [], guest_emails_sent: 0 }, 400);

    const parsed = parseWorkbook(input.buffer);
    if (parsed.errors.length) {
      const note = errorEmail(parsed.event, parsed.errors);
      return json({
        ok: false,
        errors: parsed.errors,
        warnings: parsed.warnings,
        host_notified: Boolean(note.to),
        emails: note.to ? [note] : [],
        guest_emails_sent: 0,
        ...(note.to ? {} : { message: "There is no valid host email, so this error is shown here instead of being emailed." }),
      }, 400);
    }

    let extra = [];
    try { extra = normaliseReplies(input.replies); }
    catch (e) { return json({ ok: false, errors: [e.message], emails: [], guest_emails_sent: 0 }, 400); }

    const result = await runEvent({ event: parsed.event, guests: parsed.guests, replies: [...parsed.replies, ...extra] });
    result.warnings = [...parsed.warnings, ...result.warnings];
    return json(result);
  } catch (err) {
    return json({ ok: false, errors: ["Something went wrong while processing the file: " + (err?.message || err)], emails: [], guest_emails_sent: 0 }, 500);
  }
}

export function GET() {
  return json({
    endpoint: "POST /api/run",
    accepts: [
      "multipart/form-data with the workbook in field \"file\" (optional field \"replies\" = JSON array)",
      "application/json { \"file_base64\": \"...\", \"replies\": [...] }",
      "raw .xlsx bytes as the request body",
    ],
    reply_format: { guest_id: "G001", minute: 12, text: "Yes! Will bring my wife, she is vegetarian" },
    workbook: "Sheet 'Guests' (Guest ID, Name, Email, VIP), sheet 'Event' (Event ID, Event Name, Venue Capacity, Host Email, Reminder After Minutes, RSVP Window Minutes), optional sheet 'Replies' (Guest ID, Minute, Reply Text)",
    template: "GET /api/template",
  });
}
