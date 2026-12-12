// Publisher-funded model route for ShiftRelay.
// The visitor's browser calls this route; the site's own provider key is added
// here, server-side, and never reaches the browser.
// It speaks the OpenAI chat-completions API so the site runtime needs no special case.
//
// The free provider tier allows 8,000 tokens a minute per model, so this route keeps
// the request small (bounded history, bounded tool output, bounded answer length) and
// moves to a second model when the first one is rate-limited. A visitor should never
// see a quota message.

const UPSTREAM = "https://api.groq.com/openai/v1/chat/completions";
const PRIMARY = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";
const SECONDARY = process.env.GROQ_MODEL_FALLBACK || "openai/gpt-oss-20b";
const MAX_OUTPUT = 700;
const MAX_MESSAGE_CHARS = 1800;
const KEEP_MESSAGES = 8;

function allowCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function clamp(text, limit) {
  const s = String(text ?? "");
  return s.length > limit ? `${s.slice(0, limit)}…[truncated]` : s;
}

// Keep the system prompt, the newest turns, and a bounded amount of text per message.
function trimMessages(messages) {
  if (!Array.isArray(messages)) return [];
  const system = messages.filter((m) => m && m.role === "system");
  const rest = messages.filter((m) => m && m.role !== "system");
  const tail = rest.slice(-KEEP_MESSAGES);
  return [...system, ...tail].map((m) => {
    const out = { role: m.role, content: clamp(m.content, MAX_MESSAGE_CHARS) };
    if (m.name) out.name = m.name;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    return out;
  });
}

async function callProvider(model, payload, key) {
  const upstream = await fetch(UPSTREAM, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ ...payload, model }),
  });
  const text = await upstream.text();
  return { ok: upstream.ok, status: upstream.status, text, type: upstream.headers.get("Content-Type") || "application/json; charset=utf-8" };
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
    messages: trimMessages(body.messages),
    stream: body.stream === true,
    max_tokens: Number.isFinite(body.max_tokens) ? Math.min(body.max_tokens, MAX_OUTPUT) : MAX_OUTPUT,
  };
  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools;
    payload.tool_choice = body.tool_choice || "auto";
  }

  try {
    let result = await callProvider(PRIMARY, payload, key);
    // 429 is this model's minute bucket; 5xx is the model itself. Another model has its own bucket.
    if (!result.ok && (result.status === 429 || result.status >= 500)) {
      const retry = await callProvider(SECONDARY, payload, key);
      if (retry.ok || result.status === 429) result = retry;
    }
    if (!result.ok) {
      res.status(result.status === 429 ? 503 : result.status);
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("The site's shared model is busy right now. Ask again in a moment.");
      return;
    }
    res.status(200);
    res.setHeader("Content-Type", result.type);
    res.setHeader("Cache-Control", "no-store");
    res.end(result.text);
  } catch {
    res.status(502).setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("The site's shared model is unreachable right now.");
  }
}
