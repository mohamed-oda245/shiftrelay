// node --test
import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { buildBrief, buildDelta, matchRule, createStore, DEFAULTS, TOOL_NAMES } from './shiftbrief.js';
import { createServer } from './serve.js';

const base = { key: 'X-1', summary: 'x', status: 'In Progress', statusCategory: 'in_progress', assignee: 'A', priority: 'Medium', labels: [], dueInDays: 10, ageHours: 100, updatedHoursAgo: 1, statusChangedHoursAgo: 1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [], url: '#X-1' };
const t = DEFAULTS;

test('done issues never reach a bucket', () => assert.equal(matchRule({ ...base, statusCategory: 'done' }, t), null));
test('blocked status wins over everything else', () => assert.equal(matchRule({ ...base, status: 'Blocked', updatedHoursAgo: 200, dueInDays: 0 }, t), 'blocked_status'));
test('waiting label is treated as waiting on someone else', () => assert.equal(matchRule({ ...base, labels: ['waiting'] }, t), 'waiting_label'));
test('stale in progress needs action', () => assert.equal(matchRule({ ...base, updatedHoursAgo: 49 }, t), 'stale_in_progress'));
test('high priority untouched beyond the shift needs action', () => assert.equal(matchRule({ ...base, priority: 'High', updatedHoursAgo: 9 }, t), 'high_priority_idle'));
test('high priority touched inside the shift is not idle', () => assert.equal(matchRule({ ...base, priority: 'High', updatedHoursAgo: 2 }, t), 'updated_inside_window'));
test('due soon is at risk', () => assert.equal(matchRule({ ...base, status: 'To Do', statusCategory: 'todo', dueInDays: 2, updatedHoursAgo: 40 }, t), 'due_soon'));
test('highest priority with no assignee is at risk', () => assert.equal(matchRule({ ...base, status: 'To Do', statusCategory: 'todo', priority: 'Highest', assignee: null, dueInDays: 9, updatedHoursAgo: 40 }, t), 'unassigned_critical'));
test('an issue that matches nothing stays off the brief', () => assert.equal(matchRule({ ...base, status: 'To Do', statusCategory: 'todo', dueInDays: 20, updatedHoursAgo: 100 }, t), null));
test('the brief counts each issue once and carries a reason on every line', () => {
  const board = { id: 'b', name: 'B', source: 'demo', shiftHours: 8, issues: [
    { ...base, key: 'A-1', updatedHoursAgo: 60 },
    { ...base, key: 'A-2', status: 'Blocked' },
    { ...base, key: 'A-3', status: 'To Do', statusCategory: 'todo', dueInDays: 1, updatedHoursAgo: 30 },
    { ...base, key: 'A-4', updatedHoursAgo: 2 }
  ] };
  const brief = buildBrief(board);
  const keys = Object.values(brief.buckets).flat().map((i) => i.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const item of Object.values(brief.buckets).flat()) assert.ok(item.rule && item.why);
  assert.equal(brief.counts.needs_action, 1);
  assert.equal(brief.counts.waiting_on, 1);
  assert.equal(brief.counts.at_risk, 1);
  assert.equal(brief.counts.changed, 1);
});

const issue = (over = {}) => ({ key: 'K-1', summary: 's', status: 'To Do', statusCategory: 'todo', assignee: 'A', url: '#K-1', ageHours: 100, updatedHoursAgo: 20, statusChangedHoursAgo: 20, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [], ...over });

test('new, moved, closed, reassigned and commented are split by the handover window', () => {
  const board = { id: 'b', name: 'B', lastHandoverHoursAgo: 8, issues: [
    issue({ key: 'N-1', ageHours: 3 }),
    issue({ key: 'M-1', statusChangedHoursAgo: 2 }),
    issue({ key: 'C-1', statusCategory: 'done', closedHoursAgo: 4 }),
    issue({ key: 'R-1', assigneeChangedHoursAgo: 1 }),
    issue({ key: 'O-1', notes: [{ id: 'n', body: 'a note', author: 'Z', atHoursAgo: 5 }] }),
    issue({ key: 'OLD-1', ageHours: 200, statusChangedHoursAgo: 90, updatedHoursAgo: 90 })
  ] };
  const d = buildDelta(board);
  assert.deepEqual(d.new.map((i) => i.key), ['N-1']);
  assert.deepEqual(d.moved.map((i) => i.key), ['M-1']);
  assert.deepEqual(d.closed.map((i) => i.key), ['C-1']);
  assert.deepEqual(d.reassigned.map((i) => i.key), ['R-1']);
  assert.deepEqual(d.commented.map((i) => i.key), ['O-1']);
});
test('a closed issue does not also count as moved', () => {
  const d = buildDelta({ id: 'b', name: 'B', lastHandoverHoursAgo: 8, issues: [issue({ statusCategory: 'done', statusChangedHoursAgo: 2, closedHoursAgo: 2 })] });
  assert.equal(d.moved.length, 0);
  assert.equal(d.closed.length, 1);
});

class Loopback {
  constructor(label) { this.label = label; this.onmessage = undefined; this.onclose = undefined; this.onerror = undefined; this.peer = null; }
  async start() {}
  async send(m) { const p = this.peer; queueMicrotask(() => p.onmessage?.(m)); }
  async close() { this.onclose?.(); this.peer?.onclose?.(); }
}
async function connectTest() {
  const store = createStore();
  const server = createServer(store);
  const a = new Loopback('client');
  const b = new Loopback('server');
  a.peer = b; b.peer = a;
  const client = new Client({ name: 'test', version: '0.1.0' });
  await server.connect(b);
  await client.connect(a);
  return {
    store,
    tools: async () => (await client.listTools()).tools,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
      let data; try { data = JSON.parse(text); } catch { data = text; }
      return { data, isError: Boolean(res.isError) };
    }
  };
}

test('the server advertises exactly the five tools', async () => {
  const sb = await connectTest();
  assert.deepEqual((await sb.tools()).map((x) => x.name).sort(), [...TOOL_NAMES].sort());
});
test('a client can read the brief and the delta over MCP', async () => {
  const sb = await connectTest();
  const brief = await sb.call('get_shift_brief', { board: 'clinic-ops' });
  assert.equal(brief.data.board.id, 'clinic-ops');
  assert.ok(brief.data.counts.needs_action + brief.data.counts.waiting_on + brief.data.counts.at_risk + brief.data.counts.changed > 0);
  const delta = await sb.call('get_delta_since_last_handover', { board: 'release-4-2' });
  assert.ok('new' in delta.data && 'moved' in delta.data);
});
test('a handover note writes and shows up in the next delta', async () => {
  const sb = await connectTest();
  const before = await sb.call('get_delta_since_last_handover', { board: 'clinic-ops' });
  await sb.call('add_handover_note', { board: 'clinic-ops', issue_key: 'CLIN-102', note: 'Evening shift takes this one.', author: 'Test' });
  const after = await sb.call('get_delta_since_last_handover', { board: 'clinic-ops' });
  assert.equal(after.data.counts.commented, before.data.counts.commented + 1);
  assert.ok(after.data.commented.some((c) => c.body === 'Evening shift takes this one.'));
});
test('an unknown board comes back as an error result, not a crash', async () => {
  const sb = await connectTest();
  const res = await sb.call('get_shift_brief', { board: 'nope' });
  assert.equal(res.isError, true);
  assert.match(String(res.data), /Unknown board/);
});
test('search finds an issue by its key', async () => {
  const sb = await connectTest();
  assert.equal((await sb.call('search_issues', { board: 'clinic-ops', query: 'CLIN-104' })).data.count, 1);
});
