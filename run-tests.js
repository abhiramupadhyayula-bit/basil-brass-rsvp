// Local tests: node test/run-tests.js  (runs without an API key using the rule-based reader)
import * as XLSX from "xlsx";
import { POST } from "../api/run.js";
import { GET as template } from "../api/template.js";

const wbBuf = (sheets) => {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};
const call = async (buf, replies) => {
  const fd = new FormData();
  fd.append("file", new Blob([buf]), "event.xlsx");
  if (replies) fd.append("replies", JSON.stringify(replies));
  const res = await POST(new Request("http://x/api/run", { method: "POST", body: fd }));
  return { status: res.status, body: await res.json() };
};
let fails = 0;
const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); if (!cond) fails++; };

const sample = Buffer.from(await (await template()).arrayBuffer());
let r = await call(sample);
console.log(r.body.final_headcount.body, "\n");
const st = Object.fromEntries(r.body.results.map((x) => [x.guestId, x.status + ":" + x.count]));
check("sample status 200", r.status === 200);
check("G001 VIP attending 1", st.G001 === "ATTENDING:1");
check("G002 attending 2", st.G002 === "ATTENDING:2");
check("G003 unclear twice -> declined", st.G003 === "DECLINED:0");
check("G004 VIP no reply", st.G004 === "NO_REPLY:0");
check("G006 attending 3", st.G006 === "ATTENDING:3");
check("total 6", r.body.summary.total_headcount === 6);
check("escalation subject", r.body.escalations[0]?.subject === "[EV-01] ESCALATION [G004]");
check("every subject starts with event id", r.body.emails.every((e) => e.subject.startsWith("[EV-01]")));
check("max 2 reminders per guest", Object.values(r.body.emails.filter(e=>e.type==="reminder").reduce((a,e)=>(a[e.guestId]=(a[e.guestId]||0)+1,a),{})).every(n=>n<=2));
check("no emails to declined/opted-out after reply", !r.body.emails.some((e) => ["G005","G007"].includes(e.guestId) && e.minute > 0 && e.type !== "reminder") );
check("G007 not reminded after opting out (opted out at 45, reminder at 60)", !r.body.emails.some(e=>e.guestId==="G007"&&e.minute===60));
check("one clarification to G003", r.body.emails.filter(e=>e.type==="clarification"&&e.guestId==="G003").length===1);
check("never contacts caterer", !r.body.emails.some(e=>/cater/i.test(e.to||"")));

// Over capacity -> waitlist
const guests = [["Guest ID","Name","Email","VIP"],["G001","A","a@x.com","No"],["G002","B","b@x.com","No"],["G003","C","c@x.com","Yes"]];
const ev = (cap) => [["Event ID","Event Name","Venue Capacity","Host Email","Reminder After Minutes","RSVP Window Minutes"],["EV-02","Offsite",cap,"h@x.com",20,60]];
r = await call(wbBuf({ Guests: guests, Event: ev(3) }), [
  { guest_id: "G001", minute: 1, text: "Yes, bringing my husband" },
  { guest_id: "G002", minute: 2, text: "Yes I'll be there" },
  { guest_id: "G003", minute: 30, text: "Yes" },
]);
const s2 = Object.fromEntries(r.body.results.map((x) => [x.guestId, x.status]));
check("VIP seated first despite replying last", s2.G003 === "ATTENDING");
check("first non-VIP (party of 2) seated", s2.G001 === "ATTENDING");
check("over capacity -> waitlisted", s2.G002 === "WAITLISTED");
check("waitlist email sent", r.body.emails.some(e=>e.type==="waitlist"&&e.guestId==="G002"));
check("headcount within capacity", r.body.summary.total_headcount <= 3);

// Bad files
const bad = async (name, buf, expectText, hostNotified) => {
  const x = await call(buf);
  check(`${name}: 400`, x.status === 400);
  check(`${name}: error mentions "${expectText}"`, x.body.errors.join(" ").toLowerCase().includes(expectText));
  check(`${name}: no guest emails`, x.body.guest_emails_sent === 0 && !x.body.emails.some(e=>e.type!=="file_error"));
  if (hostNotified !== undefined) check(`${name}: host notified=${hostNotified}`, x.body.host_notified === hostNotified);
};
await bad("missing event sheet", wbBuf({ Guests: guests }), "event details sheet is missing");
await bad("empty guest list", wbBuf({ Guests: [guests[0]], Event: ev(10) }), "guest list is empty", true);
await bad("guest with no email", wbBuf({ Guests: [...guests, ["G004","D","","No"]], Event: ev(10) }), "g004 has no email", true);
await bad("no host email", wbBuf({ Guests: guests, Event: [ev(10)[0], ["EV-03","X",10,"",20,60]] }), "no host email", false);
await bad("capacity not a number", wbBuf({ Guests: guests, Event: ev("lots") }), "capacity", true);
await bad("not an excel file", Buffer.from("hello world"), "");
const empty = await POST(new Request("http://x/api/run", { method: "POST", body: new FormData() }));
check("no file: 400", empty.status === 400);

console.log(fails ? `\n${fails} FAILED` : "\nALL PASSED");
process.exit(fails ? 1 : 0);
