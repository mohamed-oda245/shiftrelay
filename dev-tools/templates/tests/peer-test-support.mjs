// Local HTTP server that stands in for the second origin in the open-agentic tests.
// It serves the caller fixture from this repo (caller/handover_caller.hocon) with its
// partner link pointed at the local test peer, so a fresh clone runs these tests without
// a sibling checkout and never reaches the published site.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(new URL('../../../', import.meta.url).pathname);
const mime = { '.html':'text/html; charset=utf-8', '.json':'application/json; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8' };
const PUBLISHED = 'https://mohamed-oda245.github.io/shiftrelay/shiftrelay_handover';
const LOCAL_PEER = 'http://127.0.0.1:8215/shiftrelay_handover';

// The caller's published manifest, with the peer narrowed to the local test origin.
const callerManifest = (published) => ({
  brand: 'ShiftRelay Caller Demo',
  networks: [{
    name: 'handover_caller',
    front_man: 'caller_assistant',
    hocon: './handover_caller.network.json',
    description: 'A separate demo website that calls ShiftRelay for a handover after visitor consent.',
    tags: ['agentified-website', 'interoperability-demo'],
    sample_queries: ['What needs action now on clinic-ops?', 'What is waiting on release-4-2?'],
  }],
  llm_router: { base_url: 'browser://mock', mock: true, mock_router: 'browser://mock', byok_router: 'https://api.otari.ai/api/v1' },
  allowed_peers: [published ? 'https://mohamed-oda245.github.io' : 'http://127.0.0.1:8215'],
  peer_policy: { mode: 'closed', deny_origins: [], note: published ? 'Only the public ShiftRelay Pages origin is allowed.' : 'The local test peer only.' },
  agent_mcp: { protocol: 'nsdeploy-agent-mcp/v1', network: 'handover_caller', front_man: 'caller_assistant', available: false, reason: 'Static browser caller demo.' },
  theme: { primary: '#4b5563' },
  linking: {
    protocol: 'nsdeploy-link/v1',
    exports: [{ network: 'handover_caller', front_man: 'caller_assistant', aliases: ['handover_caller', 'caller_assistant'], url: 'handover_caller' }],
    imports: [],
    link_updates: { mode: 'browser-local' },
  },
  deployment: { mode: 'static', self_contained_runtime: true, browser_mock: true, direct_byok: false, direct_mcp_requires_cors: false, public_mcp_facade: false },
});

export async function serveCaller(port = 8216) {
  const hocon = await readFile(path.join(root, 'caller/handover_caller.hocon'), 'utf8');
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    try {
      if (pathname === '/agent-manifest.json') {
        res.setHeader('Content-Type', mime['.json']);
        res.writeHead(200).end(JSON.stringify(callerManifest(false)));
        return;
      }
      if (pathname === '/handover_caller.network.json') {
        res.setHeader('Content-Type', mime['.json']);
        res.writeHead(200).end(hocon.split(PUBLISHED).join(LOCAL_PEER));
        return;
      }
      const file = path.resolve(root, '.' + pathname);
      if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
      const bytes = await readFile(file);
      res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream');
      res.writeHead(200).end(bytes);
    } catch { res.writeHead(404).end('Not found'); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '0.0.0.0', resolve); });
  return { server, url: `http://127.0.0.1:${port}` };
}
