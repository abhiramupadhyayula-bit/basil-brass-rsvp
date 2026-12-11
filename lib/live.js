// The live system: real emails, real replies, real time.
// startEvent() runs on upload. tick() runs every minute (scheduler) and on every status check:
// it reads new replies from the inbox, sends reminders that are due, and closes the window on time.
import { createRun, inviteEmails, applyReply, dueReminders, closeEvent, errorEmail } from "./engine.js";
import { interpretReply } from "./ai.js";
import { getMail } from "./mail.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { getStore, saveRun, loadRun, activeRunIds, addActive, removeActive } from "./store.js";

const minutesSince = (start, t) => Math.max(0, Math.floor((t - start) / 60000));

// Try to send every queued email; anything that fails stays queued for the next tick.
async function flush(run, now) {
  const mail = getMail();
  const still = [];
  for (const e of run.outbox) {
    try {
      // With a send-only service, a guest who hits Reply reaches the host instead of a dead inbox.
      await mail.send(mail.usesReplyLinks && e.guestId ? { ...e, replyTo: run.event.hostEmail } : e);
      run.emails.push({ ...e, sentAt: now });
    } catch (err) {
      e.attempts = (e.attempts || 0) + 1;
      e.lastError = String(err?.message || err).slice(0, 200);
      still.push(e);
    }
  }
  run.outbox = still;
}

// The inbox position: only mail that arrives after an event starts is read as a reply.
async function ensureCursor() {
  const store = getStore();
  let cur = await store.get("inbox:cursor");
  if (!cur) {
    cur = await getMail().latestUid();
    await store.set("inbox:cursor", cur);
  }
  return cur;
}

// Bad file: tell the host (if there is a valid host email) and send nothing to guests.
export async function reportFileError(event, errors) {
  const note = errorEmail(event, errors);
  let delivered = false;
  if (note.to && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(note.to)) {
    try { await getMail().send(note); delivered = true; } catch { delivered = false; }
  }
  return { note, delivered };
}

export async function startEvent({ event, guests, warnings = [] }, now = Date.now(), appUrl = process.env.APP_URL) {
  await ensureCursor();
  const runId = `${event.id}-${now.toString(36)}`.replace(/[^A-Za-z0-9_-]/g, "");
  const run = createRun({ event, guests, runId, startedAt: now });
  // Every guest gets a private reply link (the token stops anyone answering for someone else).
  if (appUrl) {
    run.appUrl = String(appUrl).replace(/\/+$/, "");
    run.tokens = Object.fromEntries(guests.map((g) => [g.id, randomBytes(12).toString("hex")]));
  }
  run.warnings.push(...warnings);
  run.outbox = inviteEmails(run);
  await flush(run, now);
  await saveRun(run);
  await addActive(runId);
  return run;
}

// Which open event does this email belong to? Match the sender to a guest; if several events
// have that guest, prefer the one whose [EVENT-ID] is in the subject, then the newest.
function matchRun(runs, msg) {
  const candidates = runs.filter((r) => r.status === "open" && r.guests.some((g) => g.email.toLowerCase() === msg.from));
  if (!candidates.length) return null;
  const tagged = candidates.filter((r) => msg.subject.includes(`[${r.event.id}]`));
  const pool = tagged.length ? tagged : candidates;
  return pool.sort((a, b) => b.startedAt - a.startedAt)[0];
}

export async function tick(now = Date.now()) {
  const store = getStore();
  if (!(await store.lock("tick:lock", 55))) return { skipped: "another tick is running" };
  try {
    const ids = await activeRunIds();
    const runs = (await Promise.all(ids.map(loadRun))).filter(Boolean);
    const report = { replies_read: 0, ignored_emails: 0, reminders: 0, closed: [] };

    // 1) Read new replies from the inbox
    if (runs.length) {
      const mail = getMail();
      let cur = await ensureCursor();
      let { messages, validity } = await mail.fetchSince(cur.uid);
      if (cur.validity && validity !== cur.validity) { cur = await mail.latestUid(); messages = []; } // mailbox was reset
      const own = (mail.address || "").toLowerCase();
      const usable = [];
      for (const m of messages.sort((a, b) => a.uid - b.uid)) {
        cur = { uid: Math.max(cur.uid, m.uid), validity };
        if (!m.from || m.from === own || /mailer-daemon|postmaster|no-?reply/.test(m.from) || !m.text) { report.ignored_emails++; continue; }
        const run = matchRun(runs, m);
        if (!run) { report.ignored_emails++; continue; }
        const guest = run.guests.find((g) => g.email.toLowerCase() === m.from);
        usable.push({ run, guest, m, minute: minutesSince(run.startedAt, Math.min(m.date, now)) });
      }
      const parsed = await Promise.all(usable.map((u) => interpretReply(u.m.text)));
      usable.forEach((u, i) => {
        u.run.outbox.push(...applyReply(u.run, u.guest.id, u.minute, u.m.text, parsed[i]));
        report.replies_read++;
      });
      await store.set("inbox:cursor", cur);
    }

    // 2) Reminders that are due, and 3) close any window that has run out
    for (const run of runs) {
      if (run.status !== "open") continue;
      const minute = minutesSince(run.startedAt, now);
      const rem = dueReminders(run, Math.min(minute, run.event.window - 1));
      report.reminders += rem.length;
      run.outbox.push(...rem);
      if (minute >= run.event.window) {
        run.outbox.push(...closeEvent(run));
        run.closedAt = now;
        report.closed.push(run.runId);
      }
    }

    // 4) Send everything and save
    for (const run of runs) {
      if (run.outbox.length) await flush(run, now);
      await saveRun(run);
      if (run.status === "closed" && !run.outbox.length) await removeActive(run.runId);
    }
    return report;
  } finally {
    await store.del("tick:lock");
  }
}

// What the dashboard shows for one event.
export function publicView(run, now = Date.now()) {
  const minute = minutesSince(run.startedAt, now);
  return {
    ok: true,
    runId: run.runId,
    event: run.event,
    status: run.status,
    started_at: new Date(run.startedAt).toISOString(),
    minutes_elapsed: minute,
    closes_at: new Date(run.startedAt + run.event.window * 60000).toISOString(),
    guests: run.guests.map((g) => {
      const s = run.state[g.id];
      return { guestId: g.id, name: g.name, email: g.email, vip: g.vip, stage: s.stage, plus_ones: s.plus, dietary: s.dietary, reminders: s.reminders };
    }),
    results: run.results,
    summary: run.summary,
    final_headcount: run.final_headcount,
    escalations: run.escalations,
    emails: run.emails.map(({ sentAt, ...e }) => ({ ...e, sent_at: new Date(sentAt).toISOString() })),
    unsent: run.outbox.map(({ to, subject, lastError, attempts }) => ({ to, subject, lastError, attempts })),
    replies_read: run.log,
    warnings: run.warnings,
  };
}

// ---- Replies through the guest's reply link ----
const sameToken = (a, b) => {
  const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || ""));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};

async function withLock(fn) {
  const store = getStore();
  for (let i = 0; i < 40; i++) {
    if (await store.lock("tick:lock", 55)) {
      try { return await fn(); } finally { await store.del("tick:lock"); }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("The system is busy. Please try again in a minute.");
}

const STAGE_TEXT = {
  pending: "We haven't had your answer yet.",
  yes: "You're down as coming.",
  declined: "You're down as not coming.",
  opted_out: "You asked us not to email you about this event.",
  awaiting_clarification: "We weren't sure what you meant and asked you to clarify.",
  unclear_final: "We still couldn't tell, so you're counted as not attending.",
};

function guestView(run, g, extra = {}) {
  const s = run.state[g.id];
  const closed = run.status !== "open";
  let outcome = STAGE_TEXT[s.stage];
  if (s.stage === "yes" && s.plus) outcome = `You're down as coming, with ${s.plus} guest${s.plus > 1 ? "s" : ""}.`;
  if (closed && run.results) {
    const r = run.results.find((x) => x.guestId === g.id);
    outcome = { ATTENDING: `Your seat is confirmed (${r.count} seat${r.count > 1 ? "s" : ""}).`,
      WAITLISTED: "The venue is full, so you're on the waitlist.", DECLINED: "You're counted as not attending.",
      NO_REPLY: "The RSVP window closed before we heard from you." }[r.status];
  }
  return {
    ok: true, event: { id: run.event.id, name: run.event.name }, guest: { id: g.id, name: g.name },
    open: !closed && !["declined", "opted_out", "unclear_final"].includes(s.stage),
    closes_at: new Date(run.startedAt + run.event.window * 60000).toISOString(),
    stage: s.stage, outcome, dietary: s.dietary, ...extra,
  };
}

async function findGuest(runId, guestId, token) {
  const run = await loadRun(runId);
  const g = run?.guests.find((x) => x.id === guestId);
  if (!run || !g || !sameToken(token, run.tokens?.[guestId])) return { error: "This reply link isn't valid. Please use the link from your latest email." };
  return { run, g };
}

export async function guestStatus(runId, guestId, token, now = Date.now()) {
  try { await tick(now); } catch { /* fine */ }
  const { run, g, error } = await findGuest(runId, guestId, token);
  return error ? { ok: false, error } : guestView(run, g);
}

export async function webReply(runId, guestId, token, text, now = Date.now()) {
  const clean = String(text || "").trim().slice(0, 2000);
  if (!clean) return { ok: false, error: "Please write your answer first." };
  await tick(now).catch(() => {}); // close the window first if its time is up
  return withLock(async () => {
    const { run, g, error } = await findGuest(runId, guestId, token);
    if (error) return { ok: false, error };
    if (run.status !== "open") return guestView(run, g, { note: "Sorry, the RSVP window has already closed." });
    const minute = minutesSince(run.startedAt, now);
    if (minute >= run.event.window) return guestView(run, g, { note: "Sorry, the RSVP window has already closed." });
    const parsed = await interpretReply(clean);
    const before = run.state[g.id].stage;
    const out = applyReply(run, g.id, minute, clean, parsed);
    run.outbox.push(...out);
    if (run.outbox.length) await flush(run, now);
    await saveRun(run);
    const after = run.state[g.id].stage;
    const note = after === "awaiting_clarification"
      ? "Thanks! We couldn't tell for sure whether you're coming. Please answer again with a clear yes or no, how many people you're bringing, and any dietary needs."
      : ["declined", "opted_out", "unclear_final"].includes(before) ? "We'd already recorded your answer, so nothing has changed."
      : "Thanks, we've got your answer. You'll hear from us when the RSVP window closes.";
    return guestView(run, g, { note });
  });
}

export { loadRun };
