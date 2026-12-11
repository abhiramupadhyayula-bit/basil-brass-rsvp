// Processing step: every rule from the brief lives here, in plain code.
// The AI (ai.js) only interprets reply text; it never decides seats or who gets emailed.
//
// The rules are written as small steps (invite, reply, reminders, close) that work on one
// "run" object. The live system (api/events.js + api/tick.js) calls these steps as real time
// passes and real emails arrive; runEvent() below calls the same steps on a simulated timeline.
import { interpretReply } from "./ai.js";

export const MAX_REMINDERS = 2;

const ask = (run, guestId) =>
  (replyLink(run, guestId) ? `Please use the link below to tell us:\n` : `Please reply to this email and tell us:\n`) +
  `1. Are you coming? (yes / no)\n` +
  `2. Are you bringing anyone? If so, how many?\n` +
  `3. Any dietary requirements for you or your guests?\n\n` +
  `If you'd rather not get emails about this event, just say so and we'll stop.`;

const title = (event) => event.name || event.id;

export function errorEmail(event, errors) {
  const tag = event?.id ? `[${event.id}]` : "[NO-EVENT-ID]";
  return {
    minute: 0,
    type: "file_error",
    to: event?.hostEmail || null,
    subject: `${tag} Guest list problem: nothing has been sent`,
    body:
      `We couldn't use the guest list you uploaded, so no emails have gone out to guests.\n\n` +
      `What needs fixing:\n` +
      errors.map((e) => `- ${e}`).join("\n") +
      `\n\nFix the file and upload it again.`,
  };
}

// A new run: everything the system needs to remember about one event.
export function createRun({ event, guests, runId = null, startedAt = 0 }) {
  return {
    runId,
    event,
    guests,
    startedAt,
    status: "open",
    state: Object.fromEntries(
      guests.map((g) => [g.id, {
        stage: "pending", reminders: 0, roundsDone: 0, clarified: false,
        plus: 0, dietary: [], repliedAt: null, replyOrder: null,
      }])
    ),
    replyCount: 0,
    emails: [],   // every email the system has sent, with the minute it went out
    log: [],      // how each reply was read
    warnings: [],
    results: null,
    summary: null,
    final_headcount: null,
    escalations: [],
  };
}

// Guest emails that ask for an answer carry the guest's own reply link when the live system uses one.
export const replyLink = (run, guestId) =>
  run.appUrl && run.tokens?.[guestId]
    ? `${run.appUrl}/reply.html?r=${encodeURIComponent(run.runId)}&g=${encodeURIComponent(guestId)}&t=${run.tokens[guestId]}`
    : null;

const mail = (run, minute, type, to, subject, body, guestId) => {
  const link = guestId && ["invite", "reminder", "clarification"].includes(type) ? replyLink(run, guestId) : null;
  if (link) body += `\n\nAnswer here, in your own words (takes 30 seconds):\n${link}`;
  return { minute, type, to, subject: `[${run.event.id}] ${subject}`, body, ...(guestId ? { guestId } : {}) };
};

// Step 1: invite everyone at minute 0.
export function inviteEmails(run) {
  return run.guests.map((g) =>
    mail(run, 0, "invite", g.email, `You're invited: ${title(run.event)} - please RSVP`,
      `Hi ${g.name || "there"},\n\nYou're invited to ${title(run.event)}.\n\n${ask(run, g.id)}`, g.id));
}

// Step 2: a guest replied. `parsed` is the AI's reading: {intent, plus_ones, dietary}.
// Returns the emails this reply causes (at most one clarifying question).
export function applyReply(run, guestId, minute, text, parsed) {
  const g = run.guests.find((x) => x.id === guestId);
  const s = run.state[guestId];
  if (!g || !s || run.status !== "open") return [];
  if (minute >= run.event.window) {
    run.warnings.push(`${guestId} replied at minute ${minute}, after the RSVP window closed at ${run.event.window}; ignored.`);
    return [];
  }
  run.log.push({ minute, guestId, reply: text, read_as: parsed });

  if (["declined", "opted_out", "unclear_final"].includes(s.stage)) return []; // never contact again
  if (parsed.intent === "opt_out") { s.stage = "opted_out"; return []; }
  if (parsed.intent === "no") { s.stage = "declined"; return []; }
  if (parsed.intent === "yes") {
    if (s.stage !== "yes") { s.repliedAt = minute; s.replyOrder = run.replyCount++; } // order of clear yeses decides the queue
    s.stage = "yes";
    s.plus = parsed.plus_ones;
    s.dietary = parsed.dietary;
    return [];
  }
  // unclear
  if (s.stage === "yes") return []; // a vague follow-up doesn't undo a clear yes
  if (!s.clarified) {
    s.clarified = true;
    s.stage = "awaiting_clarification";
    return [mail(run, minute, "clarification", g.email, `Quick check: are you coming to ${title(run.event)}?`,
      `Hi ${g.name || "there"},\n\nThanks for your reply. We couldn't tell for sure whether you're coming.\n` +
        `Could you reply with a clear yes or no, plus how many people you're bringing and any dietary needs?\n\n` +
        `If we don't get a clear answer before the RSVP window closes, we'll have to count you as not attending.`, g.id)];
  }
  s.stage = "unclear_final";
  return [];
}

// Step 3: reminders. Round k is due at k x gap minutes, only before the window closes, at most 2.
// Each guest who still hasn't replied gets one reminder per round (never more than 2 in all).
export function dueReminders(run, minute) {
  const { reminderGap: gap, window } = run.event;
  let rounds = 0;
  for (let k = 1; k <= MAX_REMINDERS; k++) if (k * gap <= minute && k * gap < window) rounds = k;
  const out = [];
  for (const g of run.guests) {
    const s = run.state[g.id];
    if (s.roundsDone >= rounds) continue;
    s.roundsDone = rounds; // if a round was missed, catch up with one reminder, not two at once
    if (s.stage !== "pending" || s.reminders >= MAX_REMINDERS) continue;
    s.reminders++;
    out.push(mail(run, minute, "reminder", g.email, `Reminder: please RSVP for ${title(run.event)}`,
      `Hi ${g.name || "there"},\n\nWe haven't heard back from you yet about ${title(run.event)}.\n\n${ask(run, g.id)}`, g.id));
  }
  return out;
}

// Step 4: the window closes. Allocate seats (VIPs first, then reply order), escalate silent VIPs,
// tell guests the outcome, and send the host one Final headcount email.
export function closeEvent(run) {
  if (run.status !== "open") return [];
  const { event } = run;
  const close = event.window;
  const st = run.state;
  const wanting = run.guests
    .filter((g) => st[g.id].stage === "yes")
    .sort((a, b) => (b.vip - a.vip) || st[a.id].replyOrder - st[b.id].replyOrder);
  let seatsLeft = event.capacity;
  const seated = new Set();
  for (const g of wanting) {
    const party = 1 + st[g.id].plus;
    if (party <= seatsLeft) { seated.add(g.id); seatsLeft -= party; }
  }

  const results = run.guests.map((g) => {
    const s = st[g.id];
    let status;
    if (s.stage === "yes") status = seated.has(g.id) ? "ATTENDING" : "WAITLISTED";
    else if (s.stage === "pending") status = "NO_REPLY";
    else status = "DECLINED"; // declined, opted out, or still unclear after clarification
    return { guestId: g.id, name: g.name, vip: g.vip, status, count: status === "ATTENDING" ? 1 + s.plus : 0,
      dietary: status === "ATTENDING" ? s.dietary : [] };
  });

  const out = [];
  // VIPs who never replied: escalate to the host straight away, one email each.
  for (const r of results.filter((r) => r.vip && r.status === "NO_REPLY")) {
    out.push(mail(run, close, "escalation", event.hostEmail, `ESCALATION [${r.guestId}]`,
      `VIP guest ${r.guestId}${r.name ? ` (${r.name})` : ""} has not replied and the RSVP window has closed.\n` +
        `They are NOT counted in the final headcount. Please decide whether to hold a seat for them.`));
  }
  // Tell guests the outcome (never anyone who declined or opted out).
  for (const r of results) {
    const g = run.guests.find((x) => x.id === r.guestId);
    if (r.status === "ATTENDING")
      out.push(mail(run, close, "confirmation", g.email, `Your seat is confirmed for ${title(event)}`,
        `Hi ${g.name || "there"},\n\nYou're confirmed for ${title(event)}: ${r.count} seat${r.count > 1 ? "s" : ""} reserved.`, g.id));
    if (r.status === "WAITLISTED")
      out.push(mail(run, close, "waitlist", g.email, `You're on the waitlist for ${title(event)}`,
        `Hi ${g.name || "there"},\n\nThank you for replying. The venue is full, so you are on the waitlist and do NOT have a confirmed seat yet.\n` +
          `We'll contact you if a seat opens up.`, g.id));
  }
  // One final email to the host.
  const total = results.reduce((n, r) => n + r.count, 0);
  const dietary = {};
  for (const r of results) for (const d of r.dietary) dietary[d] = (dietary[d] || 0) + 1;
  const lines = results.map((r) => `${r.guestId} | ${r.status} | ${r.count}`);
  const dietLines = Object.keys(dietary).length
    ? Object.entries(dietary).sort((a, b) => b[1] - a[1]).map(([d, n]) => `${d}: ${n}`)
    : ["None reported"];
  const finalBody = [...lines, "", `Total headcount: ${total}`, "", "Dietary requirements:", ...dietLines].join("\n");
  const final = mail(run, close, "final_headcount", event.hostEmail, "Final headcount", finalBody);
  out.push(final);

  run.status = "closed";
  run.results = results;
  run.summary = {
    total_headcount: total,
    capacity: event.capacity,
    seats_left: event.capacity - total,
    dietary,
    counts: results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {}),
  };
  run.final_headcount = { to: final.to, subject: final.subject, body: finalBody };
  run.escalations = out.filter((e) => e.type === "escalation").map(({ to, subject, body }) => ({ to, subject, body }));
  return out;
}

// Live status of every guest before the window closes (for the dashboard).
export function liveStatus(run) {
  return run.guests.map((g) => {
    const s = run.state[g.id];
    return { guestId: g.id, name: g.name, vip: g.vip, stage: s.stage, plus_ones: s.plus, dietary: s.dietary, reminders: s.reminders };
  });
}

// Simulator: run a whole event in one request from a list of replies with minutes.
// Uses exactly the same steps as the live system.
export async function runEvent({ event, guests, replies = [] }) {
  const run = createRun({ event, guests });
  const sent = [...inviteEmails(run)];

  const byId = new Map(guests.map((g) => [g.id, g]));
  const byEmail = new Map(guests.map((g) => [g.email.toLowerCase(), g]));
  const usable = [];
  replies.forEach((r, i) => {
    const g = (r.guestId && byId.get(r.guestId)) || (r.email && byEmail.get(r.email.toLowerCase()));
    if (!g) return run.warnings.push(`A reply ("${r.text.slice(0, 40)}") doesn't match any guest and was ignored.`);
    const minute = Number.isFinite(r.minute) ? r.minute : 0;
    if (minute < 0) return run.warnings.push(`A reply from ${g.id} has a negative time and was ignored.`);
    if (minute >= event.window)
      return run.warnings.push(`${g.id} replied at minute ${minute}, after the RSVP window closed at ${event.window}; ignored.`);
    usable.push({ g, minute, text: r.text, order: i });
  });
  const parsed = await Promise.all(usable.map((u) => interpretReply(u.text)));
  usable.forEach((u, i) => (u.parsed = parsed[i]));

  // Replies and reminder rounds in time order; at the same minute, replies come first.
  const timeline = usable.map((u) => ({ kind: "reply", minute: u.minute, order: u.order, u }));
  for (let k = 1; k <= MAX_REMINDERS; k++) {
    const m = k * event.reminderGap;
    if (m < event.window) timeline.push({ kind: "reminder", minute: m, order: Infinity });
  }
  timeline.sort((a, b) => a.minute - b.minute || (a.kind === b.kind ? a.order - b.order : a.kind === "reply" ? -1 : 1));
  for (const item of timeline) {
    if (item.kind === "reminder") sent.push(...dueReminders(run, item.minute));
    else sent.push(...applyReply(run, item.u.g.id, item.minute, item.u.text, item.u.parsed));
  }
  sent.push(...closeEvent(run));
  run.emails = sent;

  return {
    ok: true,
    event,
    warnings: run.warnings,
    summary: run.summary,
    results: run.results,
    final_headcount: run.final_headcount,
    escalations: run.escalations,
    emails: sent.sort((a, b) => a.minute - b.minute),
    replies_read: run.log,
  };
}
