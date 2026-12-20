// Transports for the Shiftbrief MCP server. The tools themselves live in shiftbrief.js.
//
//   node serve.js            HTTP: the demo page on / and the MCP endpoint on /mcp
//   node serve.js --stdio    stdio, for Claude Desktop and other local clients
//
// api/mcp.js style serverless use: call handleMcp(req, res) from your function, one server per request.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { dispatch, storeFromEnv, TOOL_NAMES } from './shiftbrief.js';

// The MCP SDK binding: the transports below speak the protocol, the tool table in shiftbrief.js decides.
export function createServer(store, { name = 'shiftbrief', version = '0.1.0', readOnly = false } = {}) {
  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => dispatch('tools/list', {}, store, { readOnly }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      return await dispatch('tools/call', req.params, store, { readOnly });
    } catch (err) {
      return { content: [{ type: 'text', text: String(err.message || err) }], isError: true };
    }
  });
  return server;
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

export async function handleMcp(req, res, store = null, options = {}) {
  if (!store) store = await storeFromEnv(process.env);
  let body = '';
  for await (const chunk of req) body += chunk;
  let parsed;
  try {
    parsed = body ? JSON.parse(body) : undefined;
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null }));
  }
  const server = createServer(store, options);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsed);
}

export async function createHttpServer({ env = process.env, publicDir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const store = await storeFromEnv(env);
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, source: store.source, tools: TOOL_NAMES.length }));
    }
    if (url.pathname === '/mcp' || url.pathname === '/api/mcp') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
        return res.end(JSON.stringify({ error: 'Use POST for MCP' }));
      }
      return handleMcp(req, res, store);
    }
    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const full = path.join(publicDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      res.writeHead(200, { 'content-type': TYPES[path.extname(full)] || 'application/octet-stream' });
      return fs.createReadStream(full).pipe(res);
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found');
  });
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  if (process.argv.includes('--stdio')) {
    const store = await storeFromEnv(process.env);
    const server = createServer(store);
    await server.connect(new StdioServerTransport());
    console.error(`shiftbrief: ${store.source} board source, ${TOOL_NAMES.length} tools, ready on stdio`);
  } else {
    const port = Number(process.env.PORT || 3000);
    const server = await createHttpServer();
    server.listen(port, () => {
      console.log(`demo  http://localhost:${port}\nMCP   http://localhost:${port}/mcp`);
    });
  }
}
