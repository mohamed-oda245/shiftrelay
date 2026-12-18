// The demo page: an MCP client and the MCP server from shiftbrief.js, connected in the page over an
// in-memory transport, plus the page logic. Built into mcp.bundle.js with esbuild; index.html loads
// the bundle only.
import { createStore, dispatch } from './shiftbrief.js';

// A minimal MCP client: the same three JSON-RPC methods every MCP client sends, over a loopback
// into the tool table in shiftbrief.js. The Node server binds that same table to the MCP SDK.
async function connect({ onMessage } = {}) {
  const store = createStore();
  const log = [];
  let id = 0;
  const rpc = async (method, params) => {
    const req = { jsonrpc: '2.0', id: ++id, method, params };
    log.push({ from: 'client', to: 'server', message: req });
    onMessage?.({ from: 'client', to: 'server', message: req });
    const result = await dispatch(method, params, store);
    const res = { jsonrpc: '2.0', id: req.id, result };
    log.push({ from: 'server', to: 'client', message: res });
    onMessage?.({ from: 'server', to: 'client', message: res });
    return result;
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shiftbrief-demo', version: '0.1.0' } });
  return {
    store,
    log,
    tools: async () => (await rpc('tools/list', {})).tools,
    async call(name, args = {}) {
      try {
        const res = await rpc('tools/call', { name, arguments: args });
        const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
        let data = null;
        try { data = JSON.parse(text); } catch { data = text; }
        return { data, raw: res, isError: Boolean(res.isError) };
      } catch (err) {
        return { data: String(err.message || err), raw: null, isError: true };
      }
    }
  };
}

// ---------------------------------------------------------------- page logic
const $ = (sel) => document.querySelector(sel);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else n.setAttribute(k, v);
  }
  for (const k of kids) n.append(k);
  return n;
};

const BUCKET_LABELS = { needs_action: 'Needs action now', waiting_on: 'Waiting on others', at_risk: 'At risk', changed: 'Changed this shift' };
const DELTA_LABELS = { new: 'new', moved: 'status changed', closed: 'closed', reassigned: 'reassigned', commented: 'commented' };

let sb = null;
let boardId = null;
// The live board, when the site's own server route can read Jira. Null means the page is on the
// published snapshot, and the page says so rather than pretending.
let liveBrief = null;
let liveInfo = null;
const LIVE_ID = 'live-jira';
let lastBrief = null;
const expanded = new Set();
let messageCount = 0;

function renderConsole(entry) {
  messageCount += 1;
  $('#console-count').textContent = `${messageCount} message${messageCount === 1 ? '' : 's'}`;
  const body = $('#console-body');
  const m = entry.message || {};
  const kind = m.method ? m.method : m.id !== undefined && m.result ? 'result' : m.error ? 'error' : 'notification';
  const arrow = entry.from === 'client' ? 'client -> server' : 'server -> client';
  const row = el('div', { class: 'rpc' },
    el('span', { class: 'dir', text: arrow + '  ' }),
    el('span', { class: 'm', text: kind + (m.method === 'tools/call' ? ' ' + (m.params?.name || '') : '') })
  );
  const det = el('details');
  det.append(el('summary', { text: 'raw JSON-RPC' }), el('pre', { text: JSON.stringify(m, null, 2) }));
  row.append(det);
  body.append(row);
  body.scrollTop = body.scrollHeight;
}

async function call(name, args) {
  const res = await sb.call(name, args);
  if (res.isError) throw new Error(typeof res.data === 'string' ? res.data : JSON.stringify(res.data));
  return res.data;
}

function card(item) {
  return el('div', { class: 'card', 'data-key': item.key },
    el('div', { class: 'key' },
      /^https?:/i.test(item.url || '')
        ? el('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer', text: item.key })
        : document.createTextNode(item.key)),
    el('div', { class: 'summary', text: item.summary }),
    el('div', { class: 'meta' },
      el('span', { text: item.status }),
      el('span', { text: item.assignee || 'unassigned' }),
      el('span', { text: item.priority }),
      item.dueInDays !== null && item.dueInDays !== undefined
        ? el('span', { text: item.dueInDays < 0 ? `${-item.dueInDays}d overdue` : item.dueInDays === 0 ? 'due today' : `due in ${item.dueInDays}d` })
        : ''
    ),
    el('div', { class: 'why', 'data-rule': item.rule }, el('code', { text: item.rule }), document.createTextNode(item.why))
  );
}

function renderBrief(brief) {
  lastBrief = brief;
  const cols = $('#cols');
  cols.textContent = '';
  const total = Object.values(brief.counts || {}).reduce((sum, value) => sum + value, 0);
  const summary = el('div', { class: 'brief-summary', role: 'status' },
    el('strong', { text: `${total} items in the brief` }),
    el('span', { text: ` · ${brief.counts?.needs_action || 0} need action · ${brief.counts?.waiting_on || 0} waiting · ${brief.counts?.at_risk || 0} at risk · ${brief.counts?.changed || 0} changed` })
  );
  cols.append(summary);
  for (const [kind, label] of Object.entries(BUCKET_LABELS)) {
    const items = brief.groups[kind] || [];
    const col = el('div', { class: items.length ? 'col' : 'col is-empty', 'data-kind': kind, 'data-group': kind });
    col.append(el('h2', {}, el('span', { text: label }), el('span', { class: 'n', text: String(items.length) })));
    if (!items.length) col.append(el('div', { class: 'empty', text: 'Nothing here this shift.' }));
    // Show the first few and say how many more: the heading count still states the total.
    const shown = expanded.has(kind) ? items : items.slice(0, 6);
    for (const item of shown) col.append(card(item));
    if (items.length > shown.length) {
      const more = el('button', { class: 'show-all', type: 'button' }, document.createTextNode(`Show all ${items.length}`));
      more.addEventListener('click', () => { expanded.add(kind); renderBrief(lastBrief); });
      col.append(more);
    }
    cols.append(col);
  }
  const select = $('#note-issue');
  if (!select) return;
  const current = select.value;
  select.textContent = '';
  const keys = [...new Set(Object.values(brief.groups).flat().map((i) => i.key))];
  for (const k of keys) select.append(el('option', { value: k, text: k }));
  if (keys.includes(current)) select.value = current;
}

function renderDelta(delta) {
  const list = $('#delta-list');
  list.textContent = '';
  // One row per issue: an issue created inside the window can also have moved inside it,
  // and listing it twice reads as a counting bug. The sentence counts the rows below it.
  const rows = new Map();
  for (const kind of ['new', 'moved', 'closed', 'reassigned', 'commented']) {
    for (const item of delta[kind] || []) {
      const row = rows.get(item.key) || { key: item.key, summary: item.summary, labels: [], comment: '' };
      // An issue new to this read cannot also have moved between handovers: it was not
      // here last time. Say the one label that is true.
      if (kind === 'moved' && row.labels.includes('new')) continue;
      if (kind === 'new') row.labels = row.labels.filter((l) => l !== 'moved');
      if (!row.labels.includes(DELTA_LABELS[kind])) row.labels.push(DELTA_LABELS[kind]);
      if (kind === 'commented') row.comment = `${item.author}: ${item.body}`;
      rows.set(item.key, row);
    }
  }
  const count = rows.size;
  $('#delta-sub').textContent = count
    ? `Changes in the last ${delta.since_hours_ago}h: ${count} ${count === 1 ? 'issue' : 'issues'} changed.`
    : `No recorded changes in the last ${delta.since_hours_ago}h.`;
  for (const row of rows.values()) {
    list.append(el('div', { class: 'delta-row' },
      el('span', { class: 'delta-kind', text: row.labels.join(' · ') }),
      el('b', { text: row.key }),
      el('span', { text: row.comment ? `${row.summary} — ${row.comment}` : row.summary })
    ));
  }
}

// One counted sentence about the board on screen, derived from the brief itself. It states
// what the data says and nothing about what it means.
function renderMeasured(brief) {
  const desc = $('#board-desc');
  if (!desc) return;
  const items = Object.values(brief.groups || {}).flat();
  const base = desc.dataset.description || desc.textContent.replace(/\s*Of these .*$/, '');
  desc.dataset.description = base;
  if (brief.board?.id !== 'jira-snapshot' || !items.length) { desc.textContent = base; return; }
  const hours = items.map((i) => Number(i.updatedHoursAgo) || 0);
  const overWeek = hours.filter((h) => h > 168).length;
  // Floor, not round: 35460.1 hours is 1477 days and a half, and a silence that has not
  // completed its 1478th day is 1477 days. Rounding printed a day the data does not support.
  const longest = Math.floor(Math.max(...hours) / 24);
  const option = $('#board') && $('#board').selectedOptions[0];
  const read = option ? Number((option.textContent.match(/\((\d+) issues\)/) || [])[1]) : NaN;
  const counted = Number.isFinite(read)
    ? `Read ${read} real open issues from the two public projects; these rules kept ${items.length} and put them in the four groups below.`
    : `These rules kept ${items.length} real issues.`;
  desc.textContent = `${base} ${counted} ${overWeek} of the ${items.length} have had no update for more than a week, and the longest silence is ${longest} days.`;
}

async function generate({ quiet = false } = {}) {
  const btn = $('#generate');
  btn.disabled = true;
  try {
    // The live board is rendered from the server route's answer; the demo boards still run
    // through the MCP tool table in this page.
    if (boardId === LIVE_ID) {
      if (!liveBrief) {
        liveInfo = await loadLive();
        liveBrief = liveInfo.ok ? liveInfo.brief : null;
        liveStatusLine();
      }
      if (!liveBrief) throw new Error(liveInfo ? liveInfo.reason : 'the live read is not available');
      renderBrief(liveBrief);
      renderMeasured(liveBrief);
      return;
    }
    const brief = await call('get_shift_brief', { board: boardId });
    renderBrief(brief);
    renderDelta(await call('get_delta_since_last_handover', { board: boardId }));
    renderMeasured(brief);
  } catch (err) {
    $('#cols').textContent = '';
    $('#cols').append(el('div', { class: 'col' }, el('div', { class: 'empty', text: 'Could not build the brief: ' + err.message })));
    if (!quiet) console.error(err);
  } finally {
    btn.disabled = false;
  }
}

// Ask the site's own server route for the live board. The route holds the Jira token; this page
// never sees it. Any failure leaves liveBrief null and the snapshot stays on screen.
async function loadLive() {
  try {
    const res = await fetch('/api/jira/brief', { headers: { accept: 'application/json' } });
    const body = await res.json();
    if (!res.ok || !body || body.live !== true) {
      return { ok: false, reason: (body && body.reason) || `the route answered ${res.status}` };
    }
    const brief = {
      board: { id: LIVE_ID, name: body.board?.name || 'ShiftRelay Ops', source: 'jira' },
      generated_at: body.generated_at,
      shift_hours: 8,
      thresholds: body.thresholds,
      counts: body.counts,
      groups: body.groups
    };
    return { ok: true, brief, issues: body.issues, matched: body.matched, unmatched: body.unmatched, base: body.board?.base_url, project: body.board?.project };
  } catch (err) {
    return { ok: false, reason: 'the live route could not be reached' };
  }
}

function liveStatusLine() {
  const line = document.querySelector('#live-status');
  if (!line) return;
  if (liveInfo && liveInfo.ok) {
    const c = liveInfo.brief.counts || {};
    line.textContent = `Live from ${liveInfo.base} (project ${liveInfo.project}), read at ${new Date(liveInfo.brief.generated_at).toLocaleTimeString()}: ${liveInfo.issues} issues, ${c.needs_action || 0} need action, ${c.waiting_on || 0} waiting, ${c.at_risk || 0} at risk, ${c.changed || 0} changed, ${liveInfo.unmatched} matched no rule.`;
    line.dataset.live = 'yes';
  } else {
    line.textContent = `Live read unavailable right now (${liveInfo ? liveInfo.reason : 'not tried'}). The board below is the 12 Dec 2026 snapshot, not a live read.`;
    line.dataset.live = 'no';
  }
}

async function init() {
  sb = await connect({ onMessage: renderConsole });
  const { boards } = await call('list_boards');
  const select = $('#board');
  select.textContent = '';
  liveInfo = await loadLive();
  liveBrief = liveInfo.ok ? liveInfo.brief : null;
  if (liveBrief) select.append(el('option', { value: LIVE_ID, text: `${liveBrief.board.name} (live from Jira Cloud, ${liveInfo.issues} issues)` }));
  for (const b of boards) select.append(el('option', { value: b.id, text: `${b.name} (${b.issues} issues)` }));
  boardId = liveBrief ? LIVE_ID : boards[0].id;
  liveStatusLine();
  updateHeading();
  $('#board-desc').textContent = boards[0].description;
    updateCaption();
  // Build the brief on load. It is deterministic, reads the page's own data and costs
  // nothing, so a visitor sees the four groups without pressing anything. The button
  // stays, so the brief can be rebuilt after a change.
  await generate({ quiet: true });
}

function updateHeading() {
  const heading = document.querySelector('#assistant-heading');
  const option = $('#board') && $('#board').selectedOptions[0];
  if (!heading || !option) return;
  const name = option.textContent.replace(/\s*\(\d+ issues\)$/, '');
  heading.textContent = `Ask ShiftRelay about ${name}`;
}

// The sentence under the board follows the board: real data and demo data must not be
// described with the same words.
function updateCaption() {
  const pill = $('#sample-pill');
  const note = document.querySelector('#board-note');
  if (boardId === LIVE_ID) {
    if (pill) pill.textContent = 'Live read from Jira Cloud, through this site\'s own server route';
    if (note) note.textContent = 'Read now from the demo project on Jira Cloud. The API token stays server-side; this page only ever receives the brief.';
    return;
  }
  const real = boardId === 'jira-snapshot';
  if (pill) pill.textContent = real ? 'Real anonymous Jira snapshot, taken 12 Dec 2026' : 'Fictional demo board';
  if (note) {
    note.textContent = real
      ? 'Each item shows which rule put it there, why, and its Jira key, which opens the real issue.'
      : 'Counts come from this fictional demo board; each item shows its reason.';
  }
}

$('#board').addEventListener('change', (e) => {
  boardId = e.target.value;
  updateHeading();
  updateCaption();
  const opt = e.target.selectedOptions[0];
  $('#board-desc').textContent = opt ? opt.textContent.replace(/\s*\(\d+ issues\)$/, '') : '';
  generate();
});
$('#generate').addEventListener('click', () => generate());
$('#delta-btn').addEventListener('click', async () => renderDelta(await call('get_delta_since_last_handover', { board: boardId })));
$('#console-toggle').addEventListener('click', () => { const b = $('#console-body'); b.hidden = !b.hidden; });
$('#note-form')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const key = $('#note-issue').value;
  const body = $('#note-body').value.trim();
  const author = $('#note-author').value.trim() || 'Shiftbrief';
  const msg = $('#note-msg');
  if (!body) { msg.textContent = 'Write the note first.'; return; }
  const btn = $('[data-note-submit]');
  btn.disabled = true;
  try {
    const res = await call('add_handover_note', { board: boardId, issue_key: key, note: body, author });
    msg.textContent = `Recorded on ${res.issue} at ${new Date().toLocaleTimeString()} (${res.stored_in}). It is in the delta now.`;
    $('#note-body').value = '';
    // Start with the board chosen and nothing built: pressing Generate brief is the one
    // action that produces the brief, so the button always changes the page.
    $('#cols').textContent = '';
    $('#cols').append(el('div', { class: 'empty', text: 'Press Generate brief to build the handover brief for this board.' }));
  } catch (err) {
    msg.textContent = 'Could not record the note: ' + err.message;
  } finally {
    btn.disabled = false;
  }
});

init().catch((err) => {
  $('#cols').textContent = '';
  $('#cols').append(el('div', { class: 'col' }, el('div', { class: 'empty', text: 'The MCP server did not start in this browser: ' + err.message })));
});

window.Shiftbrief = { connect };
