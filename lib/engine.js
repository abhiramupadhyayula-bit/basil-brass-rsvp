// Processing step: every rule from the brief lives here, in plain code.
// The AI (ai.js) only interprets reply text; it never decides seats or who gets emailed.
import { interpretReply } from "./ai.js";

const MAX_REMINDERS = 2;

const ask = (event) =>
  `Please reply to this email and tell us:\n` +
  `1. Are you coming? (yes / no)\n` +
  `2. Are you bringing anyone? If so, how many?\n` +
  `3. Any dietary requirements for you or your guests?\n\n` +
  `If you'd rather not get emails about this event, just say so and we'll stop.`;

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

export async function runEvent({ event, guests, replies = [] }) {
  const T = `[${event.id}]`;
  const emails = [];
  const log = [];
  const warnings = [];
  const send = (minute, type, to, subject, body, guestId) =>
    emails.push({ minute, type, to, subject, body, ...(guestId ? { guestId } : {}) });

  const byId = new Map(guests.map((g) => [g.id, g]));
  const byEmail = new Map(guests.map((g) => [g.email.toLowerCase(), g]));
  const state = new Map(
    guests.map((g) => [g.id, { stage: "pending", reminders: 0, clarified: false, plus: 0, dietary: [], repliedAt: null }])
  );

  // 1) Invite everyone at minute 0
  for (const g of guests) {
    send(0, "invite", g.email, `${T} You're invited: ${event.name || event.id} - please RSVP`,
      `Hi ${g.name || "there"},\n\nYou're invited to ${event.name || event.id}.\n\n${ask(event)}`, g.id);
  }

  // 2) Match replies to guests and drop ones we can't use
  const usable = [];
  replies.forEach((r, i) => {
    const g = (r.guestId && byId.get(r.guestId)) || (r.email && byEmail.get(r.email.toLowerCase()));
    if (!g) return warnings.push(`A reply ("${r.text.slice(0, 40)}") doesn't match any guest and was ignored.`);
    const minute = Number.isFinite(r.minute) ? r.minute : 0;
    if (minute < 0) return warnings.push(`A reply from ${g.id} has a negative time and was ignored.`);
    if (minute >= event.window)
      return warnings.push(`${g.id} replied at minute ${minute}, after the RSVP window closed at ${event.window}; ignored.`);
    usable.push({ g, minute, text: r.text, order: i });
  });

  // 3) AI reads every reply (in parallel)
  const parsed = await Promise.all(usable.map((u) => interpretReply(u.text)));
  usable.forEach((u, i) => (u.parsed = parsed[i]));

  // 4) Build the timeline: replies and reminder rounds, in time order.
  //    At the same minute, replies are handled before reminders so nobody is chased right after replying.
  const timeline = usable.map((u) => ({ kind: "reply", minute: u.minute, order: u.order, u }));
  for (let k = 1; k <= MAX_REMINDERS; k++) {
    const m = k * event.reminderGap;
    if (m < event.window) timeline.push({ kind: "reminder", minute: m, order: Infinity, round: k });
  }
  timeline.sort((a, b) => a.minute - b.minute || (a.kind === b.kind ? a.order - b.order : a.kind === "reply" ? -1 : 1));

  for (const item of timeline) {
    if (item.kind === "reminder") {
      for (const g of guests) {
        const s = state.get(g.id);
        if (s.stage !== "pending" || s.reminders >= MAX_REMINDERS) continue;
        s.reminders++;
        send(item.minute, "reminder", g.email, `${T} Reminder: please RSVP for ${event.name || event.id}`,
          `Hi ${g.name || "there"},\n\nWe haven't heard back from you yet about ${event.name || event.id}.\n\n${ask(event)}`, g.id);
      }
      continue;
    }

    const { g, minute, parsed: p, text } = item.u;
    const s = state.get(g.id);
    log.push({ minute, guestId: g.id, reply: text, read_as: p });

    if (["declined", "opted_out", "unclear_final"].includes(s.stage)) continue; // never contact again

    if (p.intent === "opt_out") { s.stage = "opted_out"; continue; }
    if (p.intent === "no") { s.stage = "declined"; continue; }
    if (p.intent === "yes") {
      if (s.stage !== "yes") s.repliedAt = minute; // order of confirmed replies decides the queue
      s.stage = "yes";
      s.plus = p.plus_ones;
      s.dietary = p.dietary;
      continue;
    }
    // unclear
    if (s.stage === "yes") continue; // a vague follow-up doesn't undo a clear yes
    if (!s.clarified) {
      s.clarified = true;
      s.stage = "awaiting_clarification";
      send(minute, "clarification", g.email, `${T} Quick check: are you coming to ${event.name || event.id}?`,
        `Hi ${g.name || "there"},\n\nThanks for your reply. We couldn't tell for sure whether you're coming.\n` +
          `Could you reply with a clear yes or no, plus how many people you're bringing and any dietary needs?\n\n` +
          `If we don't get a clear answer before the RSVP window closes, we'll have to count you as not attending.`, g.id);
    } else {
      s.stage = "unclear_final";
    }
  }

  // 5) Window closes: allocate seats. VIPs first, then everyone else, each in reply order.
  const close = event.window;
  const wanting = guests
    .filter((g) => state.get(g.id).stage === "yes")
    .sort((a, b) => (b.vip - a.vip) || state.get(a.id).repliedAt - state.get(b.id).repliedAt);
  let seatsLeft = event.capacity;
  const seated = new Set();
  for (const g of wanting) {
    const party = 1 + state.get(g.id).plus;
    if (party <= seatsLeft) { seated.add(g.id); seatsLeft -= party; }
  }

  const results = guests.map((g) => {
    const s = state.get(g.id);
    let status;
    if (s.stage === "yes") status = seated.has(g.id) ? "ATTENDING" : "WAITLISTED";
    else if (s.stage === "pending") status = "NO_REPLY";
    else status = "DECLINED"; // declined, opted out, or still unclear after clarification
    return { guestId: g.id, name: g.name, vip: g.vip, status, count: status === "ATTENDING" ? 1 + s.plus : 0,
      dietary: status === "ATTENDING" ? s.dietary : [], reason: s.stage };
  });

  // 6) VIPs who never replied: escalate to the host straight away, one email each.
  for (const r of results.filter((r) => r.vip && r.status === "NO_REPLY")) {
    send(close, "escalation", event.hostEmail, `${T} ESCALATION [${r.guestId}]`,
      `VIP guest ${r.guestId}${r.name ? ` (${r.name})` : ""} has not replied and the RSVP window has closed.\n` +
        `They are NOT counted in the final headcount. Please decide whether to hold a seat for them.`);
  }

  // 7) Tell guests the outcome
  for (const r of results) {
    const g = byId.get(r.guestId);
    if (r.status === "ATTENDING")
      send(close, "confirmation", g.email, `${T} Your seat is confirmed for ${event.name || event.id}`,
        `Hi ${g.name || "there"},\n\nYou're confirmed for ${event.name || event.id}: ${r.count} seat${r.count > 1 ? "s" : ""} reserved.`, g.id);
    if (r.status === "WAITLISTED")
      send(close, "waitlist", g.email, `${T} You're on the waitlist for ${event.name || event.id}`,
        `Hi ${g.name || "there"},\n\nThank you for replying. The venue is full, so you are on the waitlist and do NOT have a confirmed seat yet.\n` +
          `We'll contact you if a seat opens up.`, g.id);
  }

  // 8) One final email to the host
  const total = results.reduce((n, r) => n + r.count, 0);
  const dietary = {};
  for (const r of results) for (const d of r.dietary) dietary[d] = (dietary[d] || 0) + 1;
  const lines = results.map((r) => `${r.guestId} | ${r.status} | ${r.count}`);
  const dietLines = Object.keys(dietary).length
    ? Object.entries(dietary).sort((a, b) => b[1] - a[1]).map(([d, n]) => `${d}: ${n}`)
    : ["None reported"];
  const finalBody = [...lines, "", `Total headcount: ${total}`, "", "Dietary requirements:", ...dietLines].join("\n");
  send(close, "final_headcount", event.hostEmail, `${T} Final headcount`, finalBody);

  return {
    ok: true,
    event,
    warnings,
    summary: {
      total_headcount: total,
      capacity: event.capacity,
      seats_left: event.capacity - total,
      dietary,
      counts: results.reduce((a, r) => ((a[r.status] = (a[r.status] || 0) + 1), a), {}),
    },
    results: results.map(({ reason, ...r }) => r),
    final_headcount: { to: event.hostEmail, subject: `${T} Final headcount`, body: finalBody },
    escalations: emails.filter((e) => e.type === "escalation").map(({ to, subject, body }) => ({ to, subject, body })),
    emails: emails.sort((a, b) => a.minute - b.minute),
    replies_read: log,
  };
}
