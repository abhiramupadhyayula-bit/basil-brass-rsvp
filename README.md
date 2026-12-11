# Basil & Brass: headcount from a guest list

Upload one event's guest list (.xlsx). The app **emails every guest for real**. Each guest answers in their
own words through a personal reply link in the email (or, with Gmail set up, by simply replying), sends reminders and one clarifying question when a reply is unclear, seats guests within
venue capacity (VIPs first, then reply order), waitlists the rest, escalates VIPs who never replied, and when
the RSVP window closes sends the host one **Final headcount** email.
It talks to guests and the host only. **It never contacts the caterer**: the host reviews the final
headcount and forwards it (human review gate).

Live app: `https://basil-brass-rsvp-rust.vercel.app`

## How to use

1. Open the live link and choose the event's .xlsx (download a sample from `/api/template`).
2. Press **Start event and email guests**. Every guest gets an invite straight away.
3. Guests reply to the email in their own words. The page shows each guest's status and every email sent,
   and updates every 20 seconds. Bookmark its link (`?id=...`) to come back later.
4. When the window closes, the host receives `[EV-01] Final headcount` and any `[EV-01] ESCALATION [G004]` emails.

**Simulate only** (tick the box) runs the whole timeline instantly from the Replies sheet or typed-in replies,
without emailing anyone. Useful for checking the rules.

### API
| Route | What it does |
|---|---|
| `POST /api/events` | Upload the workbook (multipart field `file`). Validates it, emails every guest, returns the run id |
| `GET /api/events?id=<run id>` | Where the event stands now (also reads new replies and sends due emails) |
| `GET /api/tick` | The scheduler: read replies, send due reminders, close windows. Call every minute |
| `GET/POST /api/reply` | Guest reply link: what we have on record / the guest's answer |
| `POST /api/run` | Simulator: whole event in one request from typed replies, nothing emailed |
| `GET /api/template` | Sample workbook |

### Workbook
| Sheet | Columns |
|---|---|
| Guests | Guest ID, Name, Email, VIP |
| Event (one row) | Event ID, Event Name, Venue Capacity, Host Email, Reminder After Minutes, RSVP Window Minutes |
| Replies (optional, simulator only) | Guest ID, Minute, Reply Text |

A file that is incomplete or doesn't make sense (missing sheet, empty guest list, guest with no email,
no host email, bad numbers) is rejected: **no guest is emailed**, and the host gets an email listing what
to fix. If the host email itself is missing, the problems are shown on screen instead.

## How it works

| Stage | What happens |
|---|---|
| Trigger | Host uploads the workbook; then a scheduler calls `/api/tick` every minute |
| Input | `lib/parse.js` reads the sheets; guests' answers arrive through their reply link (`reply.html`), or the Gmail inbox |
| Context | Event rules (capacity, reminder gap, window, VIP list) and each guest's state, kept in Redis (`lib/store.js`) |
| Processing | `lib/parse.js` validates; `lib/engine.js` applies every rule: reminders, clarification, opt-outs, seating |
| AI | `lib/ai.js` reads each free-text reply into `{intent, plus_ones, dietary}` |
| Output | Real emails (Brevo or Gmail): invites, reminders, clarifications, confirmations, waitlist notices, Final headcount, escalations |
| Human gate | Host reviews the final headcount before anything reaches the caterer |

The AI only interprets text. Every decision (who is emailed, who gets a seat) is plain code, so the
venue can never be overbooked by an AI mistake. Without `ANTHROPIC_API_KEY` the app uses a
rule-based reader, so it always keeps running. The live system and the simulator call the same rule
functions in `lib/engine.js`.

## Rules and decisions
- Everyone is emailed when the file is uploaded (minute 0).
- Guests with no reply get a reminder at each *gap* (minute gap, 2 x gap), at most 2, only before the window closes.
- Declined guests and anyone who asks to be left alone are never emailed again.
- Unclear reply: one clarifying email. Still unclear, or no answer by close: counted as not attending (`DECLINED`).
- Plus-ones take seats. A party is seated whole or waitlisted whole, never split.
- Seating order: VIPs first, then others, each in the order their clear "yes" arrived. A party that doesn't fit is waitlisted and the next one is tried.
- VIP with no reply: `NO_REPLY`, not counted, separate escalation email to the host when the window closes.
- Replies after the window closes are ignored (listed in `warnings`).
- Replies are matched to guests by sender address; the `[EVENT-ID]` in the subject picks the event if a guest is on more than one.
- Every subject starts with `[EVENT-ID]`. Emails that fail to send are retried on the next tick.

## Setup (once)

1. **Email (Brevo, free)**: sign up at brevo.com. Under **Senders, Domains & Dedicated IPs → Senders**, add the
   address emails should come from and click the verification link Brevo sends to it. Then create an API key under
   **SMTP & API → API Keys**. The free plan sends 300 emails a day.
2. **Storage**: in Vercel → your project → Storage → create an **Upstash for Redis** database and connect it.
   This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` automatically.
3. **Environment variables** (Vercel → Settings → Environment Variables), then **Redeploy**:

   | Name | Value |
   |---|---|
   | `BREVO_API_KEY` | the Brevo API key |
   | `MAIL_FROM` | the sender address you verified in Brevo |
   | `MAIL_FROM_NAME` | optional, default `Basil & Brass Events` |
   | `ANTHROPIC_API_KEY` | optional: AI reading of replies (otherwise rule-based) |

4. **Scheduler**: nothing to set up. `.github/workflows/tick.yml` calls `/api/tick` about every 5 minutes
   from GitHub, and the dashboard and reply pages move the event forward every time they load.
   Optional, for tighter timing: set `CRON_SECRET` in Vercel (and as a GitHub Actions secret), and add a
   [cron-job.org](https://cron-job.org) job calling `/api/tick?key=<CRON_SECRET>` every minute.

**How guests answer with Brevo:** every invite, reminder and clarifying email carries the guest's own reply link
(a private token, so nobody can answer for someone else). The page reads their answer, shows what was understood,
and lets them change it until the window closes. If a guest hits *Reply* instead, the email goes to the host
(Reply-To), so nothing is lost.

**Optional, Gmail instead of Brevo:** set `GMAIL_USER` + `GMAIL_APP_PASSWORD` (a Google app password). The app then
also reads email replies from that inbox, and reply links keep working. Gmail is used if both are set.

## Run locally
```bash
npm install
npm test            # simulator tests + live-flow tests (fake inbox, fake clock, in-memory store)
node dev-server.js  # http://localhost:3000 (set the env vars above to send real email)
```
