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
//
// Every response now says why it ended the way it did, in X-Shiftrelay-Reason, and
// carries the provider's own status in X-Shiftrelay-Upstream-Status. The visitor's
// text stays the same; the headers exist so a refusal can be diagnosed in one call
// instead of an hour of guessing.
//
// Internal probes (our own lanes, tests, agents) must identify themselves with the
// x-shiftrelay-internal header and match SHIFTRELAY_INTERNAL_TOKEN. Unless that token
// is configured, such a request is refused outright, so our tooling can never spend
// the allowance that real visitors need.

const UPSTREAM = "https://api.groq.com/openai/v1/chat/completions";
const PRIMARY = process.env.GROQ_MODEL || "qwen/qwen3.8-27b";
const SECONDARY = process.env.GROQ_MODEL_FALLBACK || "openai/gpt-oss-20b";
const MAX_OUTPUT = 200;
const MAX_MESSAGE_CHARS = 1800;
const KEEP_MESSAGES = 8;

const IP_WINDOW_MS = 60_000;
const IP_MAX_REQUESTS = 10;
const DAILY_MAX_REQUESTS = 250;

const BUSY = "The site's shared model is busy right now. Ask again in a moment.";
const FENCED = "Internal calls are not allowed on the site-funded route.";

// Best effort per warm instance: enough to stop a scraper, never in a person's way.
const perIp = new Map();
let dayStamp = "";
let dayCount = 0;

function allowCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Shiftrelay-Internal");
  res.setHeader("Access-Control-Max-Age", "86400");
  // Let the page (a different origin) read the diagnosis headers.
  res.setHeader("Access-Control-Expose-Headers", "X-Shiftrelay-Reason, X-Shiftrelay-Upstream-Status, X-Shiftrelay-Model");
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

function busy(res, reason, status = 503, upstreamStatus = "") {
  res.setHeader("X-Shiftrelay-Reason", reason);
  if (upstreamStatus) res.setHeader("X-Shiftrelay-Upstream-Status", String(upstreamStatus));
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

// A tool call the provider could not generate arrives as HTTP 200 with an error event in
// the stream, not as a failed request: Groq says "Failed to call a function ... see
// failed_generation" when its constrained decoding cannot satisfy the tool schema, which
// happens when a model writes a display name where the schema has an enum. Passing that
// through leaves the page reporting that the model did not answer, so recover here: one
// retry with the enum rule spelled out, then one with tools off so a model that already
// holds the tool result can still write the answer.
const TOOL_FAILURE = /Failed to call a function|failed_generation|event: error/;

const ENUM_NOTE = {
  role: "system",
  content:
    "Tool arguments must use the schema's enum values exactly as written. The board is one of " +
    "jira-snapshot, clinic-ops or release-4-2 - never a display name such as Jira."
};

const NO_TOOLS_NOTE = {
  role: "system",
  content: "Do not call tools in this reply. Answer in plain text from the tool results already in this conversation."
};

function toolCallFailed(text) {
  return typeof text === "string" && TOOL_FAILURE.test(text);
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
    model,
  };
}

export default async function handler(req, res) {
  allowCors(res);

  if (req.method === "OPTIONS") {
    res.setHeader("X-Shiftrelay-Reason", "preflight");
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    res.setHeader("X-Shiftrelay-Reason", "method");
    res.status(405).setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: { message: "POST only." } }));
    return;
  }

  // Our own tooling never shares the visitors' allowance.
  const internal = req.headers["x-shiftrelay-internal"];
  if (internal) {
    const token = process.env.SHIFTRELAY_INTERNAL_TOKEN;
    if (!token || String(internal) !== token) {
      res.setHeader("X-Shiftrelay-Reason", "internal-fenced");
      res.status(403).setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(FENCED);
      return;
    }
  }

  if (!withinIpLimit(clientIp(req))) {
    busy(res, "ip-window");
    return;
  }
  if (!withinDailyLimit()) {
    busy(res, "daily-cap");
    return;
  }

  const key = process.env.GROQ_API_KEY;
  if (!key) {
    busy(res, "no-key");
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
    // One attempt per model, not three: a rate-limited primary is answered by the
    // second model at once, which is both faster and a third of the token spend.
    let result = await callProvider(PRIMARY, payload, key);
    if (!result.ok && result.status >= 500) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      result = await callProvider(PRIMARY, payload, key);
    }
    if (!result.ok && (result.status === 429 || result.status >= 500)) {
      const other = await callProvider(SECONDARY, payload, key);
      if (other.ok) result = other;
      else result = other;
    }
    if (!result.ok) {
      busy(res, result.status === 429 ? "upstream-429" : "upstream-error", 503, result.status);
      return;
    }
    let recovered = "";
    if (toolCallFailed(result.text)) {
      const withNote = await callProvider(PRIMARY, { ...payload, messages: [...payload.messages, ENUM_NOTE] }, key);
      if (withNote.ok && !toolCallFailed(withNote.text)) {
        result = withNote;
        recovered = "tool-arguments";
      } else if (Array.isArray(payload.tools) && payload.tools.length) {
        const withoutTools = { ...payload, messages: [...payload.messages, NO_TOOLS_NOTE] };
        delete withoutTools.tools;
        delete withoutTools.tool_choice;
        const plain = await callProvider(PRIMARY, withoutTools, key);
        if (plain.ok && !toolCallFailed(plain.text)) {
          result = plain;
          recovered = "tools-off";
        }
      }
    }
    res.setHeader("X-Shiftrelay-Reason", "ok");
    if (recovered) res.setHeader("X-Shiftrelay-Recovered", recovered);
    res.setHeader("X-Shiftrelay-Model", result.model || "");
    res.status(200);
    res.setHeader("Content-Type", result.type);
    res.setHeader("Cache-Control", "no-store");
    res.end(result.text);
  } catch (err) {
    busy(res, "upstream-error", 502);
  }
}
