# Basil & Brass: headcount from a guest list

Upload one event's guest list (.xlsx). The app invites every guest, sends reminders, asks one clarifying
question when a reply is unclear, seats guests within venue capacity (VIPs first, then reply order),
waitlists the rest, escalates VIPs who never replied, and sends the host one **Final headcount** email.
It talks to guests and the host only. **It never contacts the caterer**: the host reviews the final
headcount and forwards it (human review gate).

Live app: `https://<your-project>.vercel.app`

## How to use

**In the browser:** open the live link, choose the .xlsx, optionally paste guest replies, press **Run event**.
Download a sample file from `/api/template`.

**From a script:** `POST /api/run`

```bash
curl -F "file=@event.xlsx" \
     -F 'replies=[{"guest_id":"G001","minute":10,"text":"Yes, will bring my wife"}]' \
     https://<your-project>.vercel.app/api/run
```

Also accepted: JSON `{"file_base64": "...", "replies": [...]}` or raw .xlsx bytes. `GET /api/run` describes the API.

### Workbook
| Sheet | Columns |
|---|---|
| Guests | Guest ID, Name, Email, VIP |
| Event (one row) | Event ID, Event Name, Venue Capacity, Host Email, Reminder After Minutes, RSVP Window Minutes |
| Replies (optional) | Guest ID, Minute, Reply Text |

Headers are matched flexibly (case, spaces and punctuation are ignored).

### Response
- `final_headcount`: the host email, subject `[EV-01] Final headcount`, one `G001 | ATTENDING | 2` line per guest, total headcount and dietary counts
- `escalations`: `[EV-01] ESCALATION [G004]` per VIP with no reply
- `emails`: every email sent, with the minute it went out
- `results`, `summary`, `warnings`, `replies_read`

A file that is incomplete or doesn't make sense returns HTTP 400 with `ok: false`, the list of problems
and the email to the host. **No guest is emailed.** If the host email itself is missing, the error is
returned on screen instead.

## How it works

| Stage | What happens |
|---|---|
| Trigger | Host uploads the workbook |
| Input | `lib/parse.js` reads both sheets |
| Context | Event rules: capacity, reminder gap, window, VIP list |
| Processing | `lib/parse.js` validates; `lib/engine.js` runs the timeline, limits reminders and clarifications, allocates seats |
| AI | `lib/ai.js` reads each free-text reply into `{intent, plus_ones, dietary}` |
| Output | Final headcount and escalations to the host; confirmations and waitlist notices to guests |
| Human gate | Host reviews the final headcount before anything reaches the caterer |

The AI only interprets text. Every decision (who is emailed, who gets a seat) is plain code, so the
venue can never be overbooked by an AI mistake. Without `ANTHROPIC_API_KEY` the app uses a
rule-based reader, so it always keeps running.

## Rules and decisions
- Everyone is emailed at minute 0. Guests with no reply get a reminder every *gap* minutes, at most 2, only before the window closes.
- Declined guests and anyone who asks to be left alone are never emailed again.
- Unclear reply: one clarifying email. Still unclear, or no answer by close: counted as not attending (`DECLINED`).
- Plus-ones take seats. A party is seated whole or waitlisted whole, never split.
- Seating order: VIPs first, then others, each in the order their clear "yes" arrived. A party that doesn't fit is waitlisted and the next one is tried.
- VIP with no reply: `NO_REPLY`, not counted, separate escalation email to the host.
- Replies after the window closes are ignored (listed in `warnings`).
- Every subject starts with `[EVENT-ID]`.
- The timeline is simulated in minutes so a whole event can be tested in one request.

## Run locally
```bash
npm install
npm test            # end-to-end tests
node dev-server.js  # http://localhost:3000
```

## Deploy
Push to a public GitHub repo, import it in Vercel (no build settings needed), and optionally add
`ANTHROPIC_API_KEY` under Settings, Environment Variables.
