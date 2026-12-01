// POST /api/run  - upload the event workbook, get back every email the system sends and the final headcount.
import { parseWorkbook } from "../lib/parse.js";
import { runEvent, errorEmail } from "../lib/engine.js";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });

function normaliseReplies(raw) {
  if (!raw) return [];
  let list = raw;
  if (typeof raw === "string") {
    try { list = JSON.parse(raw); } catch { throw new Error("The replies field is not valid JSON."); }
  }
  if (!Array.isArray(list)) throw new Error("Replies must be a JSON array.");
  return list.map((r) => ({
    guestId: String(r.guest_id ?? r.guestId ?? r.id ?? "").trim(),
    email: String(r.email ?? r.from ?? "").trim(),
    minute: Number(r.minute ?? r.minutes ?? r.at ?? r.time ?? 0),
    text: String(r.text ?? r.reply ?? r.message ?? r.body ?? "").trim(),
  })).filter((r) => r.text);
}

async function readInput(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("multipart/form-data")) {
    const form = await request.formData();
    let file = form.get("file");
    if (!file || typeof file === "string") file = [...form.values()].find((v) => typeof v !== "string");
    if (!file) return { inputError: "No file was uploaded. Send the workbook in a form field named \"file\"." };
    return { buffer: Buffer.from(await file.arrayBuffer()), replies: form.get("replies") };
  }
  if (type.includes("application/json")) {
    const body = await request.json().catch(() => null);
    if (!body) return { inputError: "The request body is not valid JSON." };
    const b64 = body.file_base64 || body.file || body.workbook;
    if (!b64) return { inputError: "No file was sent. Include the workbook as base64 in \"file_base64\"." };
    return { buffer: Buffer.from(String(b64).replace(/^data:.*?;base64,/, ""), "base64"), replies: body.replies };
  }
  const buf = Buffer.from(await request.arrayBuffer());
  if (!buf.length) return { inputError: "No file was uploaded. Send the workbook as multipart form field \"file\"." };
  return { buffer: buf, replies: null };
}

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
