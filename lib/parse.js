// Reads the event workbook and checks it makes sense.
// Nothing is sent to guests unless this returns no errors.
import * as XLSX from "xlsx";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// "Guest ID" -> "guestid", "Is VIP?" -> "isvip"
const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

function findSheet(wb, words) {
  return wb.SheetNames.find((n) => words.some((w) => norm(n).includes(w)));
}

// Pick the first column whose normalised header matches any candidate.
function pick(row, candidates) {
  const keys = Object.keys(row);
  for (const c of candidates) {
    const k = keys.find((key) => norm(key) === c);
    if (k !== undefined) return row[k];
  }
  for (const c of candidates) {
    const k = keys.find((key) => norm(key).includes(c));
    if (k !== undefined) return row[k];
  }
  return undefined;
}

const str = (v) => (v === undefined || v === null ? "" : String(v).trim());

function toBool(v) {
  const s = norm(v);
  if (["yes", "y", "true", "1", "vip"].includes(s)) return true;
  if (["no", "n", "false", "0", ""].includes(s)) return false;
  return null;
}

function toNum(v) {
  if (v === undefined || v === null || str(v) === "") return NaN;
  return Number(String(v).replace(/[^0-9.\-]/g, ""));
}

export function parseWorkbook(buffer) {
  const errors = [];
  const warnings = [];
  let wb;
  try {
    wb = XLSX.read(buffer, { type: "buffer" });
  } catch {
    return { errors: ["The file could not be read. Upload the event template as an .xlsx file."], warnings };
  }
  if (!wb.SheetNames.length) {
    return { errors: ["The file has no sheets."], warnings };
  }

  let guestName = findSheet(wb, ["guest", "roster", "invitee"]);
  let eventName = findSheet(wb, ["event", "detail"]);
  // Fall back to sheet order if names don't help (template: guests first, event second)
  if (!guestName && !eventName && wb.SheetNames.length >= 2) {
    [guestName, eventName] = wb.SheetNames;
  }
  if (!guestName) errors.push("The guest sheet is missing.");
  if (!eventName) errors.push("The event details sheet is missing.");
  if (errors.length) return { errors, warnings };

  const rows = (name) => XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: "", raw: true });

  // ---- Event ----
  const eventRows = rows(eventName).filter((r) => Object.values(r).some((v) => str(v) !== ""));
  if (!eventRows.length) errors.push("The event details sheet is empty.");
  if (eventRows.length > 1) warnings.push("The event sheet has more than one row; only the first row was used.");
  const e = eventRows[0] || {};
  const event = {
    id: str(pick(e, ["eventid", "id"])),
    name: str(pick(e, ["eventname", "name", "event"])),
    capacity: toNum(pick(e, ["venuecapacity", "capacity", "seats"])),
    hostEmail: str(pick(e, ["hostemail", "host", "reportto", "email"])),
    reminderGap: toNum(pick(e, ["reminderafterminutes", "reminderminutes", "reminder", "remindergap", "wait"])),
    window: toNum(pick(e, ["rsvpwindowminutes", "windowminutes", "window", "rsvpclose", "close", "deadline"])),
  };
  if (eventRows.length) {
    if (!event.id) errors.push("The event has no event ID.");
    if (!event.hostEmail) errors.push("The event has no host email.");
    else if (!EMAIL_RE.test(event.hostEmail)) errors.push(`The host email "${event.hostEmail}" is not a valid email address.`);
    if (!Number.isFinite(event.capacity) || event.capacity <= 0 || !Number.isInteger(event.capacity))
      errors.push("Venue capacity must be a whole number greater than 0.");
    if (!Number.isFinite(event.reminderGap) || event.reminderGap <= 0)
      errors.push("Minutes before a reminder must be a number greater than 0.");
    if (!Number.isFinite(event.window) || event.window <= 0)
      errors.push("Minutes until the RSVP window closes must be a number greater than 0.");
    if (Number.isFinite(event.window) && event.window > 120)
      warnings.push(`The RSVP window is ${event.window} minutes; the owner expects it to close within 120.`);
    if (Number.isFinite(event.window) && Number.isFinite(event.reminderGap) && event.reminderGap >= event.window)
      warnings.push("The reminder gap is not shorter than the RSVP window, so no reminders will be sent.");
  }

  // ---- Guests ----
  const guestRows = rows(guestName).filter((r) => Object.values(r).some((v) => str(v) !== ""));
  const guests = [];
  if (!guestRows.length) errors.push("The guest list is empty.");
  const seenIds = new Set();
  const seenEmails = new Set();
  guestRows.forEach((r, i) => {
    const line = i + 2; // row 1 is the header
    const g = {
      id: str(pick(r, ["guestid", "id"])),
      name: str(pick(r, ["guestname", "name", "fullname"])),
      email: str(pick(r, ["guestemail", "email", "emailid", "mail"])),
      vip: false,
    };
    const vipRaw = pick(r, ["vip", "isvip", "vipstatus"]);
    const vip = toBool(vipRaw);
    if (vip === null) {
      warnings.push(`Row ${line}: VIP value "${str(vipRaw)}" not understood; treated as not VIP.`);
    } else g.vip = vip;
    const label = g.id || `row ${line}`;
    if (!g.id) errors.push(`Row ${line} of the guest sheet has no guest ID.`);
    if (!g.email) errors.push(`Guest ${label} has no email.`);
    else if (!EMAIL_RE.test(g.email)) errors.push(`Guest ${label} has an invalid email "${g.email}".`);
    if (g.id && seenIds.has(g.id)) errors.push(`Guest ID ${g.id} appears more than once.`);
    if (g.email && seenEmails.has(g.email.toLowerCase())) errors.push(`The email ${g.email} appears more than once.`);
    if (g.id) seenIds.add(g.id);
    if (g.email) seenEmails.add(g.email.toLowerCase());
    guests.push(g);
  });

  // ---- Optional replies sheet (for running a whole test from one file) ----
  const replies = [];
  const replyName = findSheet(wb, ["repl", "response", "rsvp"]);
  if (replyName && replyName !== guestName && replyName !== eventName) {
    for (const r of rows(replyName)) {
      const text = str(pick(r, ["replytext", "reply", "text", "message", "body", "response"]));
      if (!text) continue;
      replies.push({
        guestId: str(pick(r, ["guestid", "id"])),
        email: str(pick(r, ["email", "from"])),
        minute: toNum(pick(r, ["minute", "minutes", "time", "at", "receivedat", "minuteafterstart"])),
        text,
      });
    }
  }

  return { errors, warnings, event, guests, replies };
}
