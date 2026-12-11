// The live system: real emails, real replies, real time.
// startEvent() runs on upload. tick() runs every minute (scheduler) and on every status check:
// it reads new replies from the inbox, sends reminders that are due, and closes the window on time.
import { createRun, inviteEmails, applyReply, dueReminders, closeEvent, errorEmail } from "./engine.js";
import { interpretReply } from "./ai.js";
import { getMail } from "./mail.js";
import { getStore, saveRun, loadRun, activeRunIds, addActive, removeActive } from "./store.js";

const minutesSince = (start, t) => Math.max(0, Math.floor((t - start) / 60000));

// Try to send every queued email; anything that fails stays queued for the next tick.
async function flush(run, now) {
  const mail = getMail();
  const still = [];
  for (const e of run.outbox) {
    try {
      await mail.send(e);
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

export async function startEvent({ event, guests, warnings = [] }, now = Date.now()) {
  await ensureCursor();
  const runId = `${event.id}-${now.toString(36)}`.replace(/[^A-Za-z0-9_-]/g, "");
  const run = createRun({ event, guests, runId, startedAt: now });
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

export { loadRun };
