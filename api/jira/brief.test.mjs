// Tests for the live Jira route, run with `node --test api/jira/brief.test.mjs`.
//
// The route is exercised with a stubbed fetch, so these run with no network and no credentials.
// They cover the four things that can go wrong in front of a judge: the happy path, Jira saying
// no, Jira not answering at all, and the deployment missing its credentials. Every failure has to
// come back as the snapshot with a reason, never as a quiet "live" answer.
import test from 'node:test';
import assert from 'node:assert/strict';

const fixture = {
  issues: [
    {
      key: 'SHIFT-1',
      fields: {
        summary: 'Payments: retry queue backs up when the gateway returns 503',
        status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
        assignee: null,
        priority: { name: 'Highest' },
        labels: ['payments'],
        duedate: null,
        created: new Date(Date.now() - 72 * 3600 * 1000).toISOString(),
        updated: new Date(Date.now() - 60 * 3600 * 1000).toISOString(),
        issuetype: { name: 'Bug' },
        comment: { comments: [] }
      }
    },
    {
      key: 'SHIFT-2',
      fields: {
        summary: 'Vendor contract for the SMS provider',
        status: { name: 'To Do', statusCategory: { key: 'new' } },
        assignee: null,
        priority: { name: 'High' },
        labels: ['waiting'],
        duedate: null,
        created: new Date(Date.now() - 20 * 3600 * 1000).toISOString(),
        updated: new Date(Date.now() - 10 * 3600 * 1000).toISOString(),
        issuetype: { name: 'Task' },
        comment: { comments: [] }
      }
    }
  ]
};

function mockRes() {
  const out = { statusCode: 0, headers: {}, body: null };
  return {
    setHeader(k, v) { out.headers[String(k).toLowerCase()] = v; },
    status(c) { out.statusCode = c; return this; },
    json(b) { out.body = b; return out; },
    get out() { return out; }
  };
}

const req = (ip) => ({ headers: { 'x-forwarded-for': ip }, socket: {} });

async function loadRoute(tag) {
  return (await import('./brief.js?' + tag)).default;
}

test('live read returns the four groups', async () => {
  process.env.JIRA_BASE_URL = 'https://example.atlassian.net';
  process.env.JIRA_EMAIL = 'demo@example.com';
  process.env.JIRA_API_TOKEN = 'fake';
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/rest\/api\/3\/search\/jql\?/);
    return new Response(JSON.stringify(fixture), { status: 200 });
  };
  const handler = await loadRoute('live');
  const res = mockRes();
  await handler(req('198.51.100.1'), res);
  assert.equal(res.out.statusCode, 200);
  assert.equal(res.out.body.source, 'jira');
  assert.equal(res.out.body.live, true);
  assert.equal(res.out.body.issues, 2);
  assert.equal(res.out.body.counts.waiting_on, 1);
  assert.equal(res.out.body.counts.needs_action, 1);
});

test('jira answering 500 falls back with the reason', async () => {
  process.env.JIRA_API_TOKEN = 'fake';
  globalThis.fetch = async () => new Response('nope', { status: 500 });
  const handler = await loadRoute('500');
  const res = mockRes();
  await handler(req('198.51.100.2'), res);
  assert.equal(res.out.body.source, 'snapshot');
  assert.equal(res.out.body.fallback, true);
  assert.match(res.out.body.reason, /500/);
});

test('jira not answering at all falls back with the reason', async () => {
  process.env.JIRA_API_TOKEN = 'fake';
  globalThis.fetch = async () => { throw new TypeError('network error'); };
  const handler = await loadRoute('throw');
  const res = mockRes();
  await handler(req('198.51.100.3'), res);
  assert.equal(res.out.body.fallback, true);
  assert.match(res.out.body.reason, /did not answer/);
});

test('missing credentials fall back rather than pretending', async () => {
  delete process.env.JIRA_API_TOKEN;
  const handler = await loadRoute('nocreds');
  const res = mockRes();
  await handler(req('198.51.100.4'), res);
  assert.equal(res.out.body.fallback, true);
  assert.match(res.out.body.reason, /not configured/);
});

test('one IP cannot hammer the route', async () => {
  process.env.JIRA_API_TOKEN = 'fake';
  globalThis.fetch = async () => new Response(JSON.stringify(fixture), { status: 200 });
  const handler = await loadRoute('ratelimit');
  let last;
  for (let i = 0; i < 15; i++) {
    last = mockRes();
    await handler(req('198.51.100.5'), last);
  }
  assert.equal(last.out.statusCode, 429);
  assert.match(last.out.body.reason, /per-IP/);
});
