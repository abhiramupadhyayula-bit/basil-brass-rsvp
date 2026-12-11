// Live-system tests: real flow with a fake Gmail inbox, an in-memory store and a fake clock.
// node test/live-tests.js   (no API key needed: the rule-based reader is used)
import * as XLSX from "xlsx";
import { useFakeMail, getMail, replyText } from "../lib/mail.js";
import { useMemoryStore, loadRun } from "../lib/store.js";
import { startEvent, tick, publicView, guestStatus, webReply } from "../lib/live.js";
import { parseWorkbook } from "../lib/parse.js";
import { POST } from "../api/events.js";

delete process.env.ANTHROPIC_API_KEY;
useMemoryStore();
useFakeMail();
const mail = getMail();

let fails = 0;
const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); if (!cond) fails++; };
const wb = (sheets) => {
  const b = XLSX.utils.book_new();
  for (const [n, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(b, XLSX.utils.aoa_to_sheet(rows), n);
  return XLSX.write(b, { type: "buffer", bookType: "xlsx" });
};
const MIN = 60000;
const T0 = Date.UTC(2026, 11, 12, 4, 0);
const at = (m) => T0 + m * MIN;
const sentTo = (addr, type) => mail.sent.filter((e) => e.to === addr && (!type || e.type === type));

// Event: capacity 5, reminder every 30 min, window 90 min. G001 and G004 are VIPs.
const guests = [["Guest ID", "Name", "Email", "VIP"],
  ["G001", "Ananya", "ananya@x.com", "Yes"], ["G002", "Rohit", "rohit@x.com", "No"],
  ["G003", "Kavya", "kavya@x.com", "No"], ["G004", "Vikram", "vikram@x.com", "Yes"],
  ["G005", "Neha", "neha@x.com", "No"], ["G006", "Arjun", "arjun@x.com", "No"],
  ["G007", "Priya", "priya@x.com", "No"], ["G008", "Sam", "sam@x.com", "No"]];
const event = [["Event ID", "Event Name", "Venue Capacity", "Host Email", "Reminder After Minutes", "RSVP Window Minutes"],
  ["EV-01", "Client Dinner", 5, "host@x.com", 30, 90]];

// ---- Upload: invites go out for real ----
const parsed = parseWorkbook(wb({ Guests: guests, Event: event }));
const run0 = await startEvent(parsed, T0);
check("8 invites sent at upload", mail.sent.filter((e) => e.type === "invite").length === 8);
check("invite subject starts with [EV-01]", mail.sent.every((e) => e.subject.startsWith("[EV-01]")));
const id = run0.runId;

// ---- Replies arrive in the inbox ----
const re = "Re: [EV-01] You're invited: Client Dinner - please RSVP";
mail.deliver("rohit@x.com", re, "Yes, will bring my wife. She's vegetarian.\n\nOn Fri, 12 Dec 2026 at 09:30, Basil & Brass wrote:\n> You're invited", at(5));
mail.deliver("kavya@x.com", re, "Maybe, let me check my calendar", at(10));
mail.deliver("neha@x.com", re, "Can't make it, sorry", at(12));
mail.deliver("PRIYA@x.com", "hi", "Please stop emailing me", at(14));        // no tag, upper-case sender
mail.deliver("stranger@y.com", re, "Yes!", at(15));                          // not a guest
await tick(at(16));
let run = await loadRun(id);
check("yes + wife read as party of 2", run.state.G002.stage === "yes" && run.state.G002.plus === 1);
check("quoted text stripped from reply", run.log.find((l) => l.guestId === "G002").reply.startsWith("Yes, will bring my wife") && !/wrote/.test(run.log.find((l) => l.guestId === "G002").reply));
check("'maybe' gets exactly one clarification", sentTo("kavya@x.com", "clarification").length === 1);
check("declined guest recorded", run.state.G005.stage === "declined");
check("opt-out matched without subject tag", run.state.G007.stage === "opted_out");
check("stranger's email ignored", !run.log.some((l) => l.reply === "Yes!"));

// ---- First reminder round at 30 ----
mail.deliver("kavya@x.com", "Re: [EV-01] Quick check", "Sorry, still not sure", at(31));
mail.deliver("ananya@x.com", re, "Count me in! I'm Jain.", at(32));
await tick(at(33));
run = await loadRun(id);
check("still unclear after clarification -> counted out", run.state.G003.stage === "unclear_final");
check("reminder sent to G006 (no reply yet)", sentTo("arjun@x.com", "reminder").length === 1);
check("no reminder to decliner G005", sentTo("neha@x.com", "reminder").length === 0);
check("no reminder to opted-out G007", sentTo("priya@x.com", "reminder").length === 0);
check("no reminder to G002 who replied", sentTo("rohit@x.com", "reminder").length === 0);

// ---- Ticks missed between 33 and 75: catch up with ONE reminder, not two ----
mail.deliver("arjun@x.com", re, "Coming, bringing my two kids", at(70));
mail.deliver("sam@x.com", re, "Yes I'll be there", at(72));
await tick(at(75));
run = await loadRun(id);
check("G004 got 2 reminders in total", sentTo("vikram@x.com", "reminder").length === 2);
check("never more than 2 reminders to anyone", ["ananya", "rohit", "kavya", "vikram", "neha", "arjun", "priya", "sam"].every((n) => sentTo(`${n}@x.com`, "reminder").length <= 2));
check("G006 party of 3 recorded", run.state.G006.plus === 2);
check("window still open at 75", run.status === "open" && !mail.sent.some((e) => e.type === "final_headcount"));

// ---- Reply after the window is ignored; window closes at 90 ----
mail.deliver("vikram@x.com", re, "Yes coming", at(95));
await tick(at(96));
run = await loadRun(id);
const final = mail.sent.find((e) => e.type === "final_headcount");
check("final headcount email to host", final?.to === "host@x.com" && final.subject === "[EV-01] Final headcount");
const st = Object.fromEntries(run.results.map((r) => [r.guestId, `${r.status}:${r.count}`]));
console.log("\n" + final.body + "\n");
check("VIP G001 attending 1", st.G001 === "ATTENDING:1");
check("G002 attending 2", st.G002 === "ATTENDING:2");
check("G003 declined after unclear twice", st.G003 === "DECLINED:0");
check("silent VIP G004 = NO_REPLY, not counted", st.G004 === "NO_REPLY:0");
check("G006 (party of 3) does not fit -> waitlisted", st.G006 === "WAITLISTED:0");
check("G008 next in line fits -> attending", st.G008 === "ATTENDING:1");
check("headcount 4 within capacity 5", run.summary.total_headcount === 4);
check("line format 'G001 | ATTENDING | 1'", final.body.split("\n")[0] === "G001 | ATTENDING | 1");
check("dietary counted", /jain: 1/.test(final.body) && /vegetarian: 1/.test(final.body));
check("separate escalation email for G004", mail.sent.some((e) => e.to === "host@x.com" && e.subject === "[EV-01] ESCALATION [G004]"));
check("waitlist email sent to G006", sentTo("arjun@x.com", "waitlist").length === 1);
check("confirmation sent to attending G002", sentTo("rohit@x.com", "confirmation").length === 1);
check("late reply warned and ignored", run.warnings.some((w) => /G004 replied at minute 95/.test(w)));
check("every email subject starts with [EV-01]", mail.sent.every((e) => e.subject.startsWith("[EV-01]")));
check("decliner and opted-out got nothing after invite", sentTo("neha@x.com").length === 1 && sentTo("priya@x.com").length === 1);
check("caterer never contacted", !mail.sent.some((e) => /cater/i.test(e.to)));
const before = mail.sent.length;
await tick(at(120));
check("closing is not repeated", mail.sent.length === before);
check("dashboard view works", publicView(run, at(120)).status === "closed");

// ---- A failed send is retried on the next tick ----
const p2 = parseWorkbook(wb({ Guests: [guests[0], guests[1], guests[2]], Event: [event[0], ["EV-02", "Offsite", 10, "host@x.com", 20, 60]] }));
const realSend = mail.send;
let failOnce = true;
mail.send = async (e) => { if (failOnce) { failOnce = false; throw new Error("SMTP timeout"); } return realSend(e); };
const r2 = await startEvent(p2, at(200));
check("failed invite kept for retry", r2.outbox.length === 1);
mail.send = realSend;
await tick(at(201));
check("failed invite sent on next tick", (await loadRun(r2.runId)).outbox.length === 0 && mail.sent.filter((e) => e.subject.startsWith("[EV-02]")).length === 2);

// ---- Bad file: host told, no guest emailed ----
const count = mail.sent.length;
const fd = new FormData();
fd.append("file", new Blob([wb({ Guests: [...guests, ["G009", "No Mail", "", "No"]], Event: event })]), "x.xlsx");
const res = await POST(new Request("http://x/api/events", { method: "POST", body: fd }));
const body = await res.json();
check("bad file -> 400", res.status === 400);
check("bad file -> host emailed the problem", body.host_notified === true && mail.sent.at(-1).to === "host@x.com" && /G009 has no email/.test(mail.sent.at(-1).body));
check("bad file -> no guest emails", mail.sent.length === count + 1);

// ---- Reply links (send-only service such as Brevo): guests answer on the reply page ----
mail.usesReplyLinks = true;
const p3 = parseWorkbook(wb({ Guests: [guests[0], guests[1], guests[2], guests[3], guests[4], guests[5]],
  Event: [event[0], ["EV-03", "Offsite", 3, "host@x.com", 15, 45]] }));
const T3 = at(300);
const r3 = await startEvent(p3, T3, "https://bb.example.app/");
const inv = mail.sent.find((e) => e.subject.startsWith("[EV-03]") && e.guestId === "G002");
const link = inv.body.match(/https:\/\/bb\.example\.app\/reply\.html\?\S+/)?.[0];
check("invite carries the guest's reply link", Boolean(link) && /Please use the link below/.test(inv.body));
check("guest emails reply-to the host", inv.replyTo === "host@x.com");
const q = new URL(link).searchParams;
const tok = { r: q.get("r"), g: q.get("g"), t: q.get("t") };
const st0 = await guestStatus(tok.r, tok.g, tok.t, T3 + 1 * MIN);
check("reply page loads for the guest", st0.ok && st0.open && st0.guest.id === "G002" && st0.event.id === "EV-03");
check("wrong token is refused", !(await guestStatus(tok.r, tok.g, "nope", T3 + 1 * MIN)).ok);
check("token for one guest can't answer for another", !(await webReply(tok.r, "G001", tok.t, "No", T3 + 2 * MIN)).ok);
let w = await webReply(tok.r, tok.g, tok.t, "Yes, will bring my wife. She's vegetarian.", T3 + 3 * MIN);
check("web reply recorded as yes +1", w.ok && w.stage === "yes" && /with 1 guest/.test(w.outcome));
const tokOf = async (gid) => {
  const e = mail.sent.find((x) => x.subject.startsWith("[EV-03]") && x.guestId === gid);
  const u = new URL(e.body.match(/https:\/\/\S+/)[0]).searchParams; return { r: u.get("r"), g: u.get("g"), t: u.get("t") };
};
const k3 = await tokOf("G003");
w = await webReply(k3.r, k3.g, k3.t, "Maybe, let me check", T3 + 4 * MIN);
check("unclear web reply -> clarification email + page asks again", w.stage === "awaiting_clarification" && w.open && sentTo("kavya@x.com", "clarification").some((e) => e.subject.startsWith("[EV-03]") && /reply\.html/.test(e.body)));
w = await webReply(k3.r, k3.g, k3.t, "Yes I'll be there", T3 + 6 * MIN);
check("clear answer after clarification -> yes", w.stage === "yes");
const k5 = await tokOf("G005");
w = await webReply(k5.r, k5.g, k5.t, "Please stop emailing me", T3 + 7 * MIN);
check("opt-out through the page closes the form", w.stage === "opted_out" && !w.open);
w = await webReply(k5.r, k5.g, k5.t, "Actually yes", T3 + 8 * MIN);
check("answer after opting out changes nothing", w.stage === "opted_out");
check("empty answer refused", !(await webReply(tok.r, tok.g, tok.t, "   ", T3 + 9 * MIN)).ok);
await tick(T3 + 16 * MIN);
check("reminder (with link) to silent guests only", sentTo("ananya@x.com", "reminder").some((e) => e.subject.startsWith("[EV-03]") && /reply\.html/.test(e.body)) && !sentTo("neha@x.com", "reminder").some((e) => e.subject.startsWith("[EV-03]")));
w = await webReply(tok.r, tok.g, tok.t, "Yes", T3 + 50 * MIN);
check("answer after the window closes is refused politely", /already closed/.test(w.note || ""));
const f3 = mail.sent.find((e) => e.subject === "[EV-03] Final headcount");
check("EV-03 final headcount sent", Boolean(f3) && /G002 \| ATTENDING \| 2/.test(f3.body) && /G003 \| ATTENDING \| 1/.test(f3.body) && /Total headcount: 3/.test(f3.body));
check("EV-03 silent VIP escalated", mail.sent.some((e) => e.subject === "[EV-03] ESCALATION [G001]"));
check("page shows the final outcome", (await guestStatus(tok.r, tok.g, tok.t, T3 + 51 * MIN)).outcome === "Your seat is confirmed (2 seats).");
mail.usesReplyLinks = false;

// ---- Reply cleaning ----
check("reply cleaning drops quotes", replyText("Yes\n\n> old\n> text") === "Yes");
check("reply cleaning stops at 'On ... wrote:'", replyText("No thanks\nOn Mon, 1 Dec 2026, Basil <a@b.c> wrote:\nold") === "No thanks");

console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
