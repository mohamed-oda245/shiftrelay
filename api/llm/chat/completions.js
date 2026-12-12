// Publisher-funded model route for ShiftRelay.
// The visitor's browser calls this route; the site's own provider key is added
// here, server-side, and never reaches the browser.
// It speaks the OpenAI chat-completions API so the site runtime needs no special case.

const UPSTREAM = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";

function allowCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
}

export default async function handler(req, res) {
  allowCors(res);

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.status(405).setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: { message: "POST only." } }));
    return;
  }

  const key = process.env.GROQ_API_KEY;
  if (!key) {
    res.status(503).setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("The site's shared model is not configured right now.");
    return;
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  if (!body || typeof body !== "object") body = {};

  const payload = {
    model: MODEL,
    messages: Array.isArray(body.messages) ? body.messages : [],
    stream: body.stream === true,
    max_tokens: Number.isFinite(body.max_tokens) ? Math.min(body.max_tokens, 2048) : 1024,
  };
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools;
    payload.tool_choice = body.tool_choice || "auto";
  }

  try {
    const upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
    });
    const text = await upstream.text();
    res.status(upstream.status);
    res.setHeader("Content-Type", upstream.headers.get("Content-Type") || "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(text);
  } catch {
    res.status(502).setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("The site's shared model is unreachable right now.");
  }
}
