// Publisher-funded model route for ShiftRelay.
// The visitor's browser calls this route; the site's own provider key is added
// here, server-side, and never reaches the browser.
// It speaks the OpenAI chat-completions API so the site runtime needs no special case.
//
// The endpoint is public, so it is bounded on purpose:
//   - a small per-IP window, which a person never hits and a scraper does;
//   - a per-instance daily counter;
//   - bounded request size and answer length;
//   - a second model when the first one is rate-limited.
// The hard ceiling underneath all of it is the provider's free-tier daily quota on
// the site's own account, which cannot bill anyone: there is no payment method on it.
// Whenever any of these refuse, the route answers with one plain line and the page
// falls back to its rule-based brief.

const UPSTREAM = "https://api.groq.com/openai/v1/chat/completions";
const PRIMARY = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";
const SECONDARY = process.env.GROQ_MODEL_FALLBACK || "openai/gpt-oss-20b";
const MAX_OUTPUT = 700;
const MAX_MESSAGE_CHARS = 1800;
const KEEP_MESSAGES = 8;

const IP_WINDOW_MS = 60_000;
const IP_MAX_REQUESTS = 10;
const DAILY_MAX_REQUESTS = 250;

const BUSY = "The site's shared model is busy right now. Ask again in a moment.";

// Best effort per warm instance: enough to stop a scraper, never in a person's way.
const perIp = new Map();
let dayStamp = "";
let dayCount = 0;

function allowCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const first = Array.isArray(forwarded) ? forwarded[0] : String(forwarded || "");
  return (first.split(",")[0] || req.socket?.remoteAddress || "unknown").trim();
}

function withinIpLimit(ip) {
  const now = Date.now();
  const entry = perIp.get(ip);
  if (!entry || now - entry.start > IP_WINDOW_MS) {
    perIp.set(ip, { start: now, count: 1 });
    if (perIp.size > 5000) perIp.clear();
    return true;
  }
  entry.count += 1;
  return entry.count <= IP_MAX_REQUESTS;
}

function withinDailyLimit() {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayStamp) {
    dayStamp = today;
    dayCount = 0;
  }
  dayCount += 1;
  return dayCount <= DAILY_MAX_REQUESTS;
}

function busy(res, status = 503) {
  res.status(status).setHeader("Content-Type", "text/plain; charset=utf-8");
  res.end(BUSY);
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callProvider(model, payload, key) {
  const upstream = await fetch(UPSTREAM, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ ...payload, model }),
  });
  const text = await upstream.text();
  return {
    ok: upstream.ok,
    status: upstream.status,
    text,
    type: upstream.headers.get("Content-Type") || "application/json; charset=utf-8",
  };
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
  if (!withinIpLimit(clientIp(req)) || !withinDailyLimit()) {
    busy(res);
    return;
  }

  const key = process.env.GROQ_API_KEY;
  if (!key) {
    busy(res);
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
    // A minute bucket clears on its own, so give the same model one more try after a short
    // pause, then move to the other model, which has a separate bucket. Only then give up.
    let result = await callProvider(PRIMARY, payload, key);
    if (!result.ok && (result.status === 429 || result.status >= 500)) {
      await sleep(result.status === 429 ? 1200 : 400);
      result = await callProvider(PRIMARY, payload, key);
    }
    if (!result.ok && (result.status === 429 || result.status >= 500)) {
      const other = await callProvider(SECONDARY, payload, key);
      if (other.ok) result = other;
    }
    if (!result.ok) {
      busy(res);
      return;
    }
    res.status(200);
    res.setHeader("Content-Type", result.type);
    res.setHeader("Cache-Control", "no-store");
    res.end(result.text);
  } catch {
    busy(res, 502);
  }
}
