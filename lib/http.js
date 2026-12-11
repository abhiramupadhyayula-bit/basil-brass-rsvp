// Shared request helpers for the API routes.
export const json = (data, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" },
  });

export function normaliseReplies(raw) {
  if (!raw) return [];
  let list = raw;
  if (typeof raw === "string") {
    try { list = JSON.parse(raw); } catch { throw new Error("The replies field is not valid JSON."); }
  }
  if (!Array.isArray(list)) throw new Error("Replies must be a JSON array.");
  return list.map((r) => ({
    guestId: String(r.guest_id ?? r.guestId ?? r.id ?? "").trim(),
    email: String(r.email ?? r.from ?? "").trim(),
    minute: Number(r.minute ?? r.minutes ?? r.at ?? r.time ?? 0),
    text: String(r.text ?? r.reply ?? r.message ?? r.body ?? "").trim(),
  })).filter((r) => r.text);
}

export async function readInput(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("multipart/form-data")) {
    const form = await request.formData();
    let file = form.get("file");
    if (!file || typeof file === "string") file = [...form.values()].find((v) => typeof v !== "string");
    if (!file) return { inputError: "No file was uploaded. Send the workbook in a form field named \"file\"." };
    return { buffer: Buffer.from(await file.arrayBuffer()), replies: form.get("replies") };
  }
  if (type.includes("application/json")) {
    const body = await request.json().catch(() => null);
    if (!body) return { inputError: "The request body is not valid JSON." };
    const b64 = body.file_base64 || body.file || body.workbook;
    if (!b64) return { inputError: "No file was sent. Include the workbook as base64 in \"file_base64\"." };
    return { buffer: Buffer.from(String(b64).replace(/^data:.*?;base64,/, ""), "base64"), replies: body.replies };
  }
  const buf = Buffer.from(await request.arrayBuffer());
  if (!buf.length) return { inputError: "No file was uploaded. Send the workbook as multipart form field \"file\"." };
  return { buffer: buf, replies: null };
}
