// Real email: send through Gmail (SMTP) and read guests' replies from the same Gmail inbox (IMAP).
// Needs GMAIL_USER and GMAIL_APP_PASSWORD (a Google "app password", not the normal password).
// Tests swap in a fake mailbox with useFakeMail().
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

const USER = process.env.GMAIL_USER;
const PASS = (process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");
const FROM_NAME = process.env.MAIL_FROM_NAME || "Basil & Brass Events";

// Keep only what the guest wrote: drop quoted earlier emails and signatures.
export function replyText(raw) {
  const lines = String(raw || "").replace(/\r/g, "").split("\n");
  const out = [];
  for (const line of lines) {
    const l = line.trim();
    if (/^On\b.*wrote:?$/i.test(l)) break;
    // Gmail sometimes wraps "On <date>, <name> <email>" and "wrote:" onto two lines
    if (/^On\b.*(\d{4}|AM|PM|@)/i.test(l) && out.length && /wrote:?$/i.test(lines[lines.indexOf(line) + 1]?.trim() || "")) break;
    if (/^wrote:?$/i.test(l)) { if (/^On\b/i.test(out.at(-1)?.trim() || "")) out.pop(); break; }
    if (/^-{2,}\s*Original Message/i.test(l) || /^From:\s/i.test(l) || /^Sent from my/i.test(l) || l === "--") break;
    if (l.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}

function gmail() {
  let transport;
  const imap = () => new ImapFlow({
    host: "imap.gmail.com", port: 993, secure: true,
    auth: { user: USER, pass: PASS }, logger: false,
  });
  return {
    kind: "gmail",
    address: USER,
    async send(e) {
      transport ||= nodemailer.createTransport({
        host: "smtp.gmail.com", port: 465, secure: true, auth: { user: USER, pass: PASS },
      });
      await transport.sendMail({ from: `"${FROM_NAME}" <${USER}>`, to: e.to, subject: e.subject, text: e.body });
    },
    // Highest message number in the inbox right now (so a new event ignores older mail).
    async latestUid() {
      const client = imap();
      await client.connect();
      try {
        const box = await client.mailboxOpen("INBOX");
        return { uid: box.uidNext - 1, validity: String(box.uidValidity) };
      } finally { await client.logout().catch(() => {}); }
    },
    // Every inbox message with a UID above `afterUid`.
    async fetchSince(afterUid) {
      const client = imap();
      await client.connect();
      const msgs = [];
      try {
        const box = await client.mailboxOpen("INBOX");
        if (box.uidNext - 1 <= afterUid) return { messages: [], validity: String(box.uidValidity) };
        for await (const m of client.fetch(`${afterUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
          if (m.uid <= afterUid) continue;
          const p = await simpleParser(m.source);
          msgs.push({
            uid: m.uid,
            from: (p.from?.value?.[0]?.address || "").toLowerCase(),
            subject: p.subject || "",
            text: replyText(p.text || ""),
            date: p.date ? p.date.getTime() : Date.now(),
          });
        }
        return { messages: msgs, validity: String(box.uidValidity) };
      } finally { await client.logout().catch(() => {}); }
    },
  };
}

// Fake mailbox for tests: records what was sent; tests drop replies into `inbox`.
export function fakeMail() {
  let uid = 0;
  const box = {
    kind: "fake",
    address: "rsvp@test.local",
    sent: [],
    inbox: [],
    deliver(from, subject, text, date = Date.now()) { box.inbox.push({ uid: ++uid, from: from.toLowerCase(), subject, text: replyText(text), date }); },
    async send(e) { box.sent.push({ ...e }); },
    async latestUid() { return { uid, validity: "1" }; },
    async fetchSince(after) { return { messages: box.inbox.filter((m) => m.uid > after), validity: "1" }; },
  };
  return box;
}

let mailer = USER && PASS ? gmail() : null;
export const hasMail = () => Boolean(mailer);
export const getMail = () => mailer;
export const useFakeMail = () => (mailer = fakeMail()); // tests only
