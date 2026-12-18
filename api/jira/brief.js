// Live read of the ShiftRelay demo board from Jira Cloud.
//
// The page has always shown a point-in-time snapshot of a real public tracker. This route is the
// live path: it reads the demo project (SHIFT, "ShiftRelay Ops") from Jira Cloud with a read-only
// API token held here, server-side, and runs the same buildBrief rules the rest of the site uses.
// The token never reaches the browser; the browser only ever sees the brief.
//
// The route is public, so it is bounded on purpose, the same way api/llm/chat is:
//   - a per-IP window a person never hits and a scraper does;
//   - a per-instance daily ceiling;
//   - one upstream request per call, with a hard timeout;
//   - and a short cache so a refresh loop cannot turn into a Jira flood.
//
// When the live read fails for any reason the route says so, in plain words, and the page keeps
// showing the snapshot. It never quietly serves the snapshot while claiming to be live.
import { buildBrief } from '../../shiftbrief.js';

const WINDOW_MS = 60_000;
const PER_IP_PER_WINDOW = 12;
const DAILY_CEILING = 600;
const CACHE_MS = 20_000;
const UPSTREAM_TIMEOUT_MS = 8_000;

const hits = new Map();
let dayKey = new Date().toISOString().slice(0, 10);
let dayCount = 0;
let cache = { at: 0, body: null };

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

function limited(ip) {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== dayKey) { dayKey = today; dayCount = 0; hits.clear(); }
  dayCount += 1;
  if (dayCount > DAILY_CEILING) return 'daily ceiling reached';
  const now = Date.now();
  const seen = (hits.get(ip) || []).filter((t) => now - t < WINDOW_MS);
  seen.push(now);
  hits.set(ip, seen);
  if (hits.size > 5000) hits.clear();
  return seen.length > PER_IP_PER_WINDOW ? 'per-IP window exceeded' : null;
}

const adfText = (node) => {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(adfText).join('');
  return (node.text || '') + adfText(node.content);
};

function toBoard(data, baseUrl, projectKey) {
  const now = Date.now();
  const hours = (iso) => (iso ? (now - new Date(iso).getTime()) / 3600000 : null);
  return {
    id: projectKey.toLowerCase(),
    name: 'ShiftRelay Ops',
    source: 'jira',
    baseUrl,
    shiftHours: 8,
    lastHandoverHoursAgo: 8,
    issues: (data.issues || []).map((issue) => {
      const f = issue.fields || {};
      const cat = f.status?.statusCategory?.key;
      const statusCategory = cat === 'done' ? 'done' : cat === 'indeterminate' ? 'in_progress' : 'todo';
      return {
        key: issue.key,
        summary: f.summary,
        type: f.issuetype?.name || 'Task',
        status: f.status?.name || 'Unknown',
        statusCategory,
        assignee: f.assignee?.displayName || null,
        priority: f.priority?.name || 'Medium',
        labels: f.labels || [],
        dueInDays: f.duedate ? Math.ceil((new Date(f.duedate).getTime() - now) / 86400000) : null,
        ageHours: hours(f.created) ?? 0,
        updatedHoursAgo: hours(f.updated) ?? 0,
        statusChangedHoursAgo: hours(f.updated) ?? 0,
        assigneeChangedHoursAgo: null,
        closedHoursAgo: statusCategory === 'done' ? hours(f.updated) : null,
        url: `${baseUrl}/browse/${issue.key}`,
        notes: (f.comment?.comments || []).slice(-5).map((c) => ({
          id: c.id,
          body: adfText(c.body),
          author: c.author?.displayName || 'Unknown',
          atHoursAgo: hours(c.created) ?? 0
        }))
      };
    })
  };
}

export default async function handler(req, res) {
  const baseUrl = String(process.env.JIRA_BASE_URL || '').replace(/\/$/, '');
  const email = process.env.JIRA_EMAIL;
  const token = process.env.JIRA_API_TOKEN;
  const project = process.env.JIRA_PROJECT || 'SHIFT';

  res.setHeader('cache-control', 'public, max-age=15, s-maxage=20');
  res.setHeader('x-shiftrelay-source', 'jira');

  const fail = (reason, status = 200, upstreamStatus = null) => {
    res.setHeader('x-shiftrelay-reason', reason);
    if (upstreamStatus) res.setHeader('x-shiftrelay-upstream-status', String(upstreamStatus));
    res.status(status).json({
      source: 'snapshot',
      live: false,
      fallback: true,
      reason,
      upstream_status: upstreamStatus,
      checked_at: new Date().toISOString()
    });
  };

  if (!baseUrl || !email || !token) return fail('jira credentials are not configured on this deployment');

  const ip = clientIp(req);
  const throttled = limited(ip);
  if (throttled) {
    res.setHeader('retry-after', '60');
    return fail(throttled, 429);
  }

  if (cache.body && Date.now() - cache.at < CACHE_MS) {
    res.setHeader('x-shiftrelay-cache', 'hit');
    return res.status(200).json(cache.body);
  }

  const auth = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');
  const jql = encodeURIComponent(`project = ${project} ORDER BY updated DESC`);
  const url = `${baseUrl}/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=summary,status,assignee,priority,labels,duedate,created,updated,issuetype,comment`;

  let upstream;
  try {
    upstream = await fetch(url, {
      headers: { accept: 'application/json', authorization: auth },
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });
  } catch (err) {
    return fail(`jira did not answer: ${err?.name === 'TimeoutError' ? 'timed out' : 'network error'}`);
  }

  if (!upstream.ok) {
    return fail(`jira answered ${upstream.status}`, 200, upstream.status);
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return fail('jira answered with something that was not JSON', 200, upstream.status);
  }

  const board = toBoard(data, baseUrl, project);
  if (!board.issues.length) return fail('jira returned no issues for the demo project', 200, upstream.status);

  const brief = buildBrief(board);
  const matched = Object.values(brief.counts).reduce((a, b) => a + b, 0);
  const body = {
    source: 'jira',
    live: true,
    fallback: false,
    board: { id: board.id, name: board.name, project, base_url: baseUrl },
    generated_at: brief.generated_at,
    issues: board.issues.length,
    counts: brief.counts,
    matched,
    unmatched: board.issues.length - matched,
    thresholds: brief.thresholds,
    groups: brief.groups
  };
  cache = { at: Date.now(), body };
  res.setHeader('x-shiftrelay-cache', 'miss');
  return res.status(200).json(body);
}
