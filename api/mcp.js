// The MCP endpoint for the deployed site: POST /mcp, JSON-RPC 2.0, no session, no model call.
//
// It is the same tool table the local server and the demo page use (shiftbrief.js), bound to the
// MCP SDK's streamable HTTP transport, which answers JSON instead of holding an SSE stream open so
// a judge's client and a plain fetch both get an answer in one round trip.
//
// Public endpoint, so it is bounded the same way api/jira/brief is:
//   - read-only: add_handover_note is filtered out, the endpoint can never write to Jira;
//   - a per-IP window on tools/call, so a loop cannot turn into a Jira flood;
//   - one board read per request at most, cached for half a minute in shiftbrief.js.
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from '../serve.js';
import { storeFromEnv } from '../shiftbrief.js';

const WINDOW_MS = 60_000;
const PER_IP_PER_WINDOW = 20;

const hits = new Map();

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function limited(ip) {
  const now = Date.now();
  const seen = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  seen.push(now);
  hits.set(ip, seen);
  if (hits.size > 5000) hits.clear();
  return seen.length > PER_IP_PER_WINDOW;
}

function cors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-methods', 'POST, GET, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, accept, mcp-protocol-version, mcp-session-id, authorization');
  res.setHeader('access-control-expose-headers', 'mcp-session-id, mcp-protocol-version');
  res.setHeader('access-control-max-age', '86400');
}

async function readJson(req) {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body) return JSON.parse(req.body);
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') {
    res.setHeader('allow', 'POST, OPTIONS');
    return res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST for MCP' }, id: null });
  }

  let body;
  try {
    body = await readJson(req);
  } catch {
    return res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
  }

  const calls = (Array.isArray(body) ? body : [body]).filter((m) => m?.method === 'tools/call').length;
  if (calls && limited(clientIp(req))) {
    res.setHeader('retry-after', '60');
    return res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Too many tool calls from this address. Try again in a minute.' }, id: null });
  }

  const store = await storeFromEnv(process.env);
  const server = createServer(store, { name: 'shiftrelay', version: '1.0.0', readOnly: true });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
