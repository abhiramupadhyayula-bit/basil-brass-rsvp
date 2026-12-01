// The AI step: turn a guest's free-text reply into structured data.
// The AI only interprets. All decisions (seats, reminders, waitlist) are made in engine.js.

const SYSTEM = `You read RSVP replies to an event invitation and return ONLY a JSON object, no other text.
Schema:
{"intent":"yes"|"no"|"unclear"|"opt_out","plus_ones":integer,"dietary":[string]}
Rules:
- "yes": clearly attending. "no": clearly not attending.
- "unclear": maybe, not sure, let me check, depends, conflicting, or no answer to whether they attend.
- "opt_out": asks to stop emailing, unsubscribe, remove them, leave them alone (even if also declining).
- plus_ones: number of extra people they bring (wife/husband/partner = 1, "my two kids" = 2). 0 if none or not attending.
- dietary: one short lowercase label per person with a requirement, for the guest and their plus-ones
  (e.g. "vegetarian","vegan","jain","gluten-free","nut allergy","halal","no pork","diabetic"). [] if none.`;

const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-5-5";

export async function interpretReply(text) {
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: ctrl.signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 200,
          system: SYSTEM,
          messages: [{ role: "user", content: `Reply:\n"""${text}"""` }],
        }),
      });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        const raw = (data.content || []).map((b) => b.text || "").join("");
        const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
        return { ...clean(parsed), source: "ai" };
      }
    } catch {
      // fall through to rules
    }
  }
  return { ...ruleBased(text), source: "rules" };
}

function clean(p) {
  const intent = ["yes", "no", "unclear", "opt_out"].includes(p.intent) ? p.intent : "unclear";
  let plus = Number.parseInt(p.plus_ones, 10);
  if (!Number.isFinite(plus) || plus < 0) plus = 0;
  if (plus > 10) plus = 10;
  const dietary = Array.isArray(p.dietary)
    ? p.dietary.map((d) => String(d).toLowerCase().trim()).filter((d) => d && d !== "none")
    : [];
  return { intent, plus_ones: intent === "yes" ? plus : 0, dietary: intent === "yes" ? dietary : [] };
}

// Fallback when no API key is set or the AI call fails.
const WORDNUM = { one: 1, two: 2, three: 3, four: 4, five: 5, a: 1, an: 1 };
const DIETS = [
  ["vegan", /\bvegan\b/],
  ["jain", /\bjain\b/],
  ["vegetarian", /\b(vegetarian|veggie|veg)\b(?!an)/],
  ["gluten-free", /gluten/],
  ["nut allergy", /\bnut|peanut/],
  ["halal", /\bhalal\b/],
  ["no pork", /no pork/],
  ["lactose intolerant", /lactose|dairy/],
  ["diabetic", /diabet/],
  ["seafood allergy", /shellfish|seafood/],
];

export function ruleBased(raw) {
  const t = ` ${String(raw).toLowerCase()} `;
  let intent = "unclear";
  if (/(unsubscribe|stop (emailing|mailing|sending)|leave me alone|remove me|don'?t (email|contact|mail) me|do not (email|contact) me)/.test(t)) intent = "opt_out";
  else if (/(maybe|not sure|let me check|might|perhaps|possibly|tentative|will confirm|depends|unsure)/.test(t)) intent = "unclear";
  else if (/(can'?t|cannot|won'?t|will not|unable|not coming|not attending|decline|regret|\bno\b|sorry,? i)/.test(t)) intent = "no";
  else if (/(\byes\b|attending|will be there|i'?ll be there|count me in|coming|will come|see you|accept|bring)/.test(t)) intent = "yes";

  let plus = 0;
  if (intent === "yes") {
    const m = t.match(/(?:bring(?:ing)?|plus|with|\+)\s*(?:my\s+)?(\d+|one|two|three|four|five|a|an)?\s*(wife|husband|partner|spouse|friend|friends|kid|kids|child|children|guest|guests|colleague|colleagues|son|daughter|people|others)?/);
    if (m && (m[1] || m[2])) {
      const n = m[1] ? (WORDNUM[m[1]] ?? Number.parseInt(m[1], 10)) : 1;
      plus = Number.isFinite(n) ? n : 1;
    }
    if (/\+\s*1\b|plus one/.test(t)) plus = Math.max(plus, 1);
  }

  const dietary = [];
  if (intent === "yes") for (const [label, re] of DIETS) if (re.test(t)) dietary.push(label);
  if (dietary.includes("vegan") && dietary.includes("vegetarian")) dietary.splice(dietary.indexOf("vegetarian"), 1);
  return { intent, plus_ones: plus, dietary };
}
