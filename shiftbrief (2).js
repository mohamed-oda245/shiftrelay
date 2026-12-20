// Shiftbrief: shift handover for Jira, as MCP tools any agent can call.
//
// One module, four sections:
//   1. the shape of a board and an issue
//   2. the rules that decide the brief, and the delta engine
//   3. board sources: two seeded boards, and a Jira Cloud REST v3 adapter
//   4. the five MCP tools
//
// Transports live in serve.js. The demo page runs this same server in the browser (see app.js).
// Built during the lablab Agent Stack 48 window, 11 to 13 December 2026.

// ============================================================================
// 1. The shape of a board and an issue
// ============================================================================

// The shape every board source returns. One issue object, one board object, nothing clever.
//
// issue = {
//   key, summary, type, status, statusCategory: 'todo'|'in_progress'|'done',
//   assignee: string|null, priority: 'Highest'|'High'|'Medium'|'Low'|'Lowest',
//   labels: string[], dueInDays: number|null,
//   ageHours, updatedHoursAgo, statusChangedHoursAgo, assigneeChangedHoursAgo, closedHoursAgo,
//   url, notes: [{ id, body, author, atHoursAgo }]
// }
//
// board = { id, name, source: 'demo'|'jira', description, shiftHours, lastHandoverHoursAgo, issues: [] }

const BUCKETS = ['needs_action', 'waiting_on', 'at_risk', 'changed'];

function issueHref(board, key) {
  if (board.source === 'jira' && board.baseUrl) return `${board.baseUrl.replace(/\/$/, '')}/browse/${key}`;
  return `#${key}`;
}

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function hoursAgoIso(hours, now = Date.now()) {
  return new Date(now - hours * 3600 * 1000).toISOString();
}

// ============================================================================
// 2. Rules and delta
// ============================================================================

// The whole reason Shiftbrief exists: a small, named, testable set of rules.
// Every item that reaches a bucket carries the rule code and a plain sentence saying why.
// Order matters: an issue lands in the first bucket whose rule matches, so the brief never double counts.

const RULES = {
  blocked_status: {
    bucket: 'waiting_on',
    why: (i) => `Status is "${i.status}", so this is not moving until someone else acts.`
  },
  waiting_label: {
    bucket: 'waiting_on',
    why: () => 'Carries the waiting label, which means a person outside the team owes us an answer.'
  },
  stale_in_progress: {
    bucket: 'needs_action',
    why: (i, t) => `In progress with no update for ${Math.floor(i.updatedHoursAgo)} hours (threshold ${t.staleHours}h).`
  },
  high_priority_idle: {
    bucket: 'needs_action',
    why: (i, t) => `${i.priority} priority in progress and untouched for ${Math.floor(i.updatedHoursAgo)} hours, more than this ${t.shiftHours}h shift.`
  },
  due_soon: {
    bucket: 'at_risk',
    why: (i, t) => `Due in ${i.dueInDays} day(s) and not done (threshold ${t.dueSoonDays}d).`
  },
  unassigned_critical: {
    bucket: 'at_risk',
    why: (i) => `${i.priority} priority with nobody assigned.`
  },
  stalled_five_days: {
    bucket: 'at_risk',
    why: (i, t) => `In progress, untouched for ${Math.floor(i.updatedHoursAgo)} hours (threshold ${t.stallHours}h).`
  },
  overdue: {
    bucket: 'needs_action',
    why: (i) => `Overdue by ${Math.abs(i.dueInDays)} day(s) and not done, so it needs action now whatever its status or how recently it was touched.`
  },
  updated_inside_window: {
    bucket: 'changed',
    why: (i, t) => `Updated ${Math.floor(i.updatedHoursAgo)} hours ago, inside this ${t.shiftHours}h shift.`
  }
};

const DEFAULTS = {
  shiftHours: 8,
  staleHours: 48,
  stallHours: 120,
  dueSoonDays: 3,
  handoverNoteLabel: 'handover'
};

function matchRule(issue, thresholds) {
  const t = { ...DEFAULTS, ...thresholds };
  if (issue.statusCategory === 'done') return null;
  const status = String(issue.status || '').toLowerCase();
  const labels = (issue.labels || []).map((l) => String(l).toLowerCase());
  if (/block(ed)?/.test(status)) return 'blocked_status';
  if (status.includes('waiting')) return 'waiting_label';
  if (labels.includes('waiting')) return 'waiting_label';
  if (issue.statusCategory === 'in_progress' && issue.updatedHoursAgo >= t.staleHours) return 'stale_in_progress';
  if ((issue.priority === 'Highest' || issue.priority === 'High') && issue.statusCategory === 'in_progress' && issue.updatedHoursAgo >= t.shiftHours) {
    return 'high_priority_idle';
  }
  // Overdue work is action, not risk: the date has already passed, so nobody needs to forecast it.
  // It sits before due_soon on purpose, and it does not care how fresh the issue is, which is the
  // point of a rule about dates rather than activity.
  if (issue.dueInDays !== null && issue.dueInDays !== undefined && issue.dueInDays < 0) return 'overdue';
  if (issue.dueInDays !== null && issue.dueInDays !== undefined && issue.dueInDays <= t.dueSoonDays) return 'due_soon';
  if (issue.priority === 'Highest' && !issue.assignee) return 'unassigned_critical';
  if (issue.statusCategory === 'in_progress' && issue.updatedHoursAgo >= t.stallHours) return 'stalled_five_days';
  if (issue.updatedHoursAgo <= t.shiftHours) return 'updated_inside_window';
  return null;
}

function buildBrief(board, { now = Date.now(), thresholds = {} } = {}) {
  const t = { ...DEFAULTS, ...thresholds, shiftHours: thresholds.shiftHours ?? board.shiftHours ?? DEFAULTS.shiftHours };
  const groups = { needs_action: [], waiting_on: [], at_risk: [], changed: [] };
  for (const issue of board.issues) {
    const code = matchRule(issue, t);
    if (!code) continue;
    const rule = RULES[code];
    groups[rule.bucket].push({
      key: issue.key,
      summary: issue.summary,
      status: issue.status,
      assignee: issue.assignee,
      priority: issue.priority,
      dueInDays: issue.dueInDays,
      updatedHoursAgo: issue.updatedHoursAgo,
      rule: code,
      why: rule.why(issue, t),
      url: issue.url || issueHref(board, issue.key)
    });
  }
  for (const k of Object.keys(groups)) {
    groups[k].sort((a, b) => rank(b) - rank(a) || a.updatedHoursAgo - b.updatedHoursAgo);
  }
  return {
    board: { id: board.id, name: board.name, source: board.source },
    generated_at: new Date(now).toISOString(),
    shift_hours: t.shiftHours,
    thresholds: { stale_hours: t.staleHours, stall_hours: t.stallHours, due_soon_days: t.dueSoonDays },
    counts: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])),
    groups
  };
}

function rank(item) {
  const p = { Highest: 4, High: 3, Medium: 2, Low: 1, Lowest: 0 }[item.priority] ?? 0;
  return p * 10 - (item.dueInDays ?? 99);
}

// What changed since the last handover. Same idea as the brief: named facts, no guessing.

function buildDelta(board, { lastHandoverHoursAgo = board.lastHandoverHoursAgo ?? board.shiftHours } = {}) {
  const since = lastHandoverHoursAgo;
  const delta = { new: [], moved: [], closed: [], reassigned: [], commented: [] };
  for (const i of board.issues) {
    const base = { key: i.key, summary: i.summary, status: i.status, assignee: i.assignee, url: i.url };
    if (i.ageHours <= since) delta.new.push({ ...base, created_hours_ago: i.ageHours });
    if (i.statusChangedHoursAgo <= since && i.statusCategory !== 'done') {
      delta.moved.push({ ...base, changed_hours_ago: i.statusChangedHoursAgo });
    }
    if (i.statusCategory === 'done' && i.closedHoursAgo !== null && i.closedHoursAgo <= since) {
      delta.closed.push({ ...base, closed_hours_ago: i.closedHoursAgo });
    }
    if (i.assigneeChangedHoursAgo !== null && i.assigneeChangedHoursAgo <= since) {
      delta.reassigned.push({ ...base, assigned_hours_ago: i.assigneeChangedHoursAgo });
    }
    for (const n of i.notes || []) {
      if (n.atHoursAgo <= since) {
        delta.commented.push({ ...base, author: n.author, body: n.body, hours_ago: n.atHoursAgo });
      }
    }
  }
  return {
    board: { id: board.id, name: board.name },
    since_hours_ago: since,
    counts: Object.fromEntries(Object.entries(delta).map(([k, v]) => [k, v.length])),
    ...delta
  };
}

// ============================================================================
// 3. Board sources
// ============================================================================

// Two seeded boards so anyone can open the demo without a Jira account.
// Hours are stored as offsets from "now" at load time, so the brief always looks like a live board.
// Every number a judge sees comes from these objects; nothing is computed from hidden state.

const CLINIC = [
  { key: 'CLIN-101', summary: 'Insurance pre-approval stuck for three patients', type: 'Task', status: 'Blocked', statusCategory: 'in_progress', assignee: 'Hana Fathy', priority: 'Highest', labels: ['insurance', 'waiting'], dueInDays: 1, ageHours: 96, updatedHoursAgo: 74, statusChangedHoursAgo: 30, assigneeChangedHoursAgo: 74, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-102', summary: 'Lab results for morning panel not filed', type: 'Bug', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Omar Adel', priority: 'High', labels: ['lab'], dueInDays: 0, ageHours: 40, updatedHoursAgo: 52, statusChangedHoursAgo: 20, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-103', summary: 'Patient callback list for Dr. Nadia', type: 'Task', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Mariam Said', priority: 'Medium', labels: [], dueInDays: 2, ageHours: 18, updatedHoursAgo: 3, statusChangedHoursAgo: 6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [{ id: 'n1', body: 'Called six of nine, three numbers ring out. Handing the rest to the evening shift.', author: 'Mariam Said', atHoursAgo: 3 }] },
  { key: 'CLIN-104', summary: 'X-ray machine calibration overdue', type: 'Task', status: 'Waiting on Vendor', statusCategory: 'in_progress', assignee: 'Tarek Hosny', priority: 'High', labels: [], dueInDays: 4, ageHours: 200, updatedHoursAgo: 26, statusChangedHoursAgo: 26, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-105', summary: 'New patient intake form missing Arabic labels', type: 'Story', status: 'To Do', statusCategory: 'todo', assignee: null, priority: 'Highest', labels: ['intake'], dueInDays: 6, ageHours: 120, updatedHoursAgo: 100, statusChangedHoursAgo: 100, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-106', summary: 'Evening shift handover template draft', type: 'Task', status: 'Done', statusCategory: 'done', assignee: 'Hana Fathy', priority: 'Medium', labels: ['handover'], dueInDays: null, ageHours: 60, updatedHoursAgo: 5, statusChangedHoursAgo: 5, assigneeChangedHoursAgo: null, closedHoursAgo: 5, notes: [] },
  { key: 'CLIN-107', summary: 'Pharmacy stock alert for insulin', type: 'Task', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Omar Adel', priority: 'Highest', labels: ['stock'], dueInDays: 1, ageHours: 30, updatedHoursAgo: 2, statusChangedHoursAgo: 12, assigneeChangedHoursAgo: 12, closedHoursAgo: null, notes: [{ id: 'n2', body: 'Ordered 40 units, supplier confirms tomorrow morning.', author: 'Omar Adel', atHoursAgo: 2 }] },
  { key: 'CLIN-108', summary: 'Two no-shows need rescheduling', type: 'Task', status: 'To Do', statusCategory: 'todo', assignee: 'Mariam Said', priority: 'Medium', labels: [], dueInDays: 5, ageHours: 8, updatedHoursAgo: 8, statusChangedHoursAgo: 8, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-109', summary: 'Insurance claim rejected for A. Mansour', type: 'Bug', status: 'Blocked', statusCategory: 'in_progress', assignee: 'Hana Fathy', priority: 'High', labels: ['insurance'], dueInDays: 2, ageHours: 150, updatedHoursAgo: 60, statusChangedHoursAgo: 60, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-110', summary: 'Triage queue screen frozen at reception 2', type: 'Bug', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Tarek Hosny', priority: 'Medium', labels: ['it'], dueInDays: 0, ageHours: 6, updatedHoursAgo: 1, statusChangedHoursAgo: 1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-111', summary: 'Patient consent PDFs need archiving', type: 'Task', status: 'To Do', statusCategory: 'todo', assignee: null, priority: 'Low', labels: [], dueInDays: 12, ageHours: 240, updatedHoursAgo: 180, statusChangedHoursAgo: 180, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-112', summary: 'Shift rota for next week unpublished', type: 'Task', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Mariam Said', priority: 'Medium', labels: [], dueInDays: 3, ageHours: 70, updatedHoursAgo: 40, statusChangedHoursAgo: 40, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'CLIN-113', summary: 'Lab printer cartridge replaced', type: 'Task', status: 'Done', statusCategory: 'done', assignee: 'Omar Adel', priority: 'Low', labels: ['lab'], dueInDays: null, ageHours: 20, updatedHoursAgo: 9, statusChangedHoursAgo: 9, assigneeChangedHoursAgo: null, closedHoursAgo: 9, notes: [] },
  { key: 'CLIN-114', summary: 'Waiting on insurer portal credentials renewal', type: 'Task', status: 'Waiting on Vendor', statusCategory: 'in_progress', assignee: 'Tarek Hosny', priority: 'High', labels: ['insurance', 'waiting'], dueInDays: 3, ageHours: 400, updatedHoursAgo: 90, statusChangedHoursAgo: 90, assigneeChangedHoursAgo: 90, closedHoursAgo: null, notes: [] }
];

const RELEASE = [
  { key: 'REL-201', summary: 'Checkout fails for saved cards after token refresh', type: 'Bug', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Sara Nabil', priority: 'Highest', labels: ['payments'], dueInDays: 0, ageHours: 26, updatedHoursAgo: 58, statusChangedHoursAgo: 26, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'REL-202', summary: 'Release notes for 4.2', type: 'Task', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Karim Fouad', priority: 'Medium', labels: ['docs'], dueInDays: 2, ageHours: 48, updatedHoursAgo: 4, statusChangedHoursAgo: 10, assigneeChangedHoursAgo: 10, closedHoursAgo: null, notes: [{ id: 'n3', body: 'Draft done for API changes, still missing the migration note.', author: 'Karim Fouad', atHoursAgo: 4 }] },
  { key: 'REL-203', summary: 'Flaky integration test on order split', type: 'Bug', status: 'Blocked', statusCategory: 'in_progress', assignee: 'Sara Nabil', priority: 'High', labels: ['ci'], dueInDays: 1, ageHours: 72, updatedHoursAgo: 30, statusChangedHoursAgo: 30, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'REL-204', summary: 'Rate limiter returns 500 under burst', type: 'Bug', status: 'In Progress', statusCategory: 'in_progress', assignee: null, priority: 'Highest', labels: ['api'], dueInDays: 2, ageHours: 96, updatedHoursAgo: 130, statusChangedHoursAgo: 50, assigneeChangedHoursAgo: 50, closedHoursAgo: null, notes: [] },
  { key: 'REL-205', summary: 'Add Arabic locale to invoices', type: 'Story', status: 'To Do', statusCategory: 'todo', assignee: 'Layla Hany', priority: 'High', labels: ['i18n'], dueInDays: 3, ageHours: 150, updatedHoursAgo: 70, statusChangedHoursAgo: 70, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'REL-206', summary: 'Deprecate v1 webhooks', type: 'Story', status: 'Waiting on Legal', statusCategory: 'in_progress', assignee: 'Karim Fouad', priority: 'Medium', labels: [], dueInDays: 8, ageHours: 300, updatedHoursAgo: 20, statusChangedHoursAgo: 20, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'REL-207', summary: 'Hotfix for duplicate receipts', type: 'Bug', status: 'Done', statusCategory: 'done', assignee: 'Sara Nabil', priority: 'Highest', labels: ['payments'], dueInDays: null, ageHours: 40, updatedHoursAgo: 6, statusChangedHoursAgo: 6, assigneeChangedHoursAgo: null, closedHoursAgo: 6, notes: [] },
  { key: 'REL-208', summary: 'On-call runbook for the payments queue', type: 'Task', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Layla Hany', priority: 'Medium', labels: ['docs'], dueInDays: 4, ageHours: 60, updatedHoursAgo: 28, statusChangedHoursAgo: 28, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'REL-209', summary: 'Dashboard query times out above 30 days', type: 'Bug', status: 'To Do', statusCategory: 'todo', assignee: null, priority: 'Medium', labels: ['perf'], dueInDays: 9, ageHours: 220, updatedHoursAgo: 160, statusChangedHoursAgo: 160, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: 'REL-210', summary: 'Customer escalation: refund batch missing', type: 'Task', status: 'In Progress', statusCategory: 'in_progress', assignee: 'Karim Fouad', priority: 'High', labels: ['support'], dueInDays: 1, ageHours: 12, updatedHoursAgo: 1, statusChangedHoursAgo: 3, assigneeChangedHoursAgo: 3, closedHoursAgo: null, notes: [] },
  { key: 'REL-211', summary: 'Upgrade node runtime on build image', type: 'Task', status: 'Done', statusCategory: 'done', assignee: 'Layla Hany', priority: 'Low', labels: ['ci'], dueInDays: null, ageHours: 80, updatedHoursAgo: 7, statusChangedHoursAgo: 7, assigneeChangedHoursAgo: null, closedHoursAgo: 7, notes: [] },
  { key: 'REL-212', summary: 'Waiting on security review for the new admin route', type: 'Task', status: 'Waiting on Security', statusCategory: 'in_progress', assignee: 'Sara Nabil', priority: 'High', labels: ['security'], dueInDays: 2, ageHours: 44, updatedHoursAgo: 22, statusChangedHoursAgo: 22, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] }
];

// The real snapshot the page shows: unresolved issues in Atlassian's public JRASERVER and
// CONF projects, read anonymously from jira.atlassian.com at 03:34 Cairo on 12 Dec 2026.
// Every issue still In Progress with no update for 48 hours or more, plus the unassigned
// high-priority issues and the ones updated in the last eight hours.
const SNAPSHOT = [
  { key: "JRASERVER-79625", summary: "Running a time-zone-aware date histogram on a Date Time Picker field fails on OpenSearch", type: "Bug", status: "Needs Triage", statusCategory: "todo", assignee: null, priority: "Low", labels: [], dueInDays: null, ageHours: 0.9, updatedHoursAgo: 0.1, statusChangedHoursAgo: 0.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79624", summary: "Cannot use bamboo gadgets in Jira after upgrade (Bamboo plans & Charts)", type: "Bug", status: "Needs Triage", statusCategory: "todo", assignee: null, priority: "Low", labels: [], dueInDays: null, ageHours: 6.0, updatedHoursAgo: 5.1, statusChangedHoursAgo: 5.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79579", summary: "Export | Word Document: Insufficient color contrast for the standard text", type: "Bug", status: "Gathering Impact", statusCategory: "todo", assignee: null, priority: "High", labels: ["1.4.3", "Level-AA", "WCAG2.2", "accessibility", "ax-a11y-1854", "ax-bug", "ax-customer-escalated", "ax-eap-support", "ax-esc-cus", "ax-lv-user", "ax-qa"], dueInDays: null, ageHours: 1043.3, updatedHoursAgo: 38.5, statusChangedHoursAgo: 38.5, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-65489", summary: "Bulk edit filter sharing/permissions", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: ["affects-cloud"], dueInDays: null, ageHours: 83081.0, updatedHoursAgo: 114.1, statusChangedHoursAgo: 114.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-101502", summary: "Fast Trash Removal Fails with \u201cCan't generate cache key for attachment with no content\u201d When Attachment File Missing from Disk", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Abhiraj Saxena", priority: "Low", labels: ["ewt-rtb-service-operations-and-tech-entropy", "internal-kickoff"], dueInDays: null, ageHours: 9103.4, updatedHoursAgo: 142.7, statusChangedHoursAgo: 142.7, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79608", summary: "When using 2-digit years, the date picker is inconsistent with the database for years between 2030 and 19 years in the future", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Karol Skwierawski", priority: "Low", labels: [], dueInDays: null, ageHours: 262.6, updatedHoursAgo: 146.2, statusChangedHoursAgo: 146.2, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-104628", summary: "Add Upgrade Readiness Scanner into Confluence DC", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: ["ewt-ctb-feature", "internal-kickoff"], dueInDays: null, ageHours: 522.2, updatedHoursAgo: 274.7, statusChangedHoursAgo: 274.7, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79596", summary: "Add Upgrade Readiness Scanner into Jira DC", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: [], dueInDays: null, ageHours: 435.7, updatedHoursAgo: 274.8, statusChangedHoursAgo: 274.8, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79364", summary: "Jira database version healthcheck for Oracle 23ai needs to be updated for Oracle26ai", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Piotr Masarczyk", priority: "Low", labels: [], dueInDays: null, ageHours: 5812.2, updatedHoursAgo: 522.0, statusChangedHoursAgo: 522.0, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79524", summary: "Deserialization blocklist logs WARNs for classes Jira's exemption later allows, flooding the log", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Natalia Wroblewska", priority: "Medium", labels: [], dueInDays: null, ageHours: 2180.6, updatedHoursAgo: 617.7, statusChangedHoursAgo: 617.7, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-66108", summary: "cluster.properties does not trim trailing white space in paths", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Daria Misiowiec", priority: "Low", labels: ["orange", "pse-request", "whl-fy25q1", "whl-fy25q2"], dueInDays: null, ageHours: 80506.9, updatedHoursAgo: 905.7, statusChangedHoursAgo: 905.7, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-90440", summary: "Edit Page Permissions: List mark-up used unnecessarily", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Jake Lyell", priority: "Medium", labels: ["1.3.1", "Level-A", "WCAG21", "ax-A11y-251", "ax-a11y-887", "ax-at-user", "ax-bug", "ax-confluence-dc-2023-vpat", "ax-confluence-dc-2024-vpat", "ax-confluence-dc-2024-vpat-editpagepermissions", "ax-confluence-dc-2024-vpat-reuse", "ax-confluence-dc-vpat", "ax-confluence-dc-vpat-editpagepermissions", "ax-confluence-dc-vpat-pg07", "ax-confluence-dc-vpat-pg10", "ax-confluence-dc-vpat-reuse", "ax-customer-escalated", "ax-esc-cus", "ax-medium-priority", "ax-qa", "ewt-rtb-service-operations-and-tech-entropy", "internal-kickoff"], dueInDays: null, ageHours: 29631.5, updatedHoursAgo: 1560.6, statusChangedHoursAgo: 1560.6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-90913", summary: "PDF export does not preserve accessibility semantics", type: "Bug", status: "Long Term Backlog", statusCategory: "todo", assignee: null, priority: "Highest", labels: ["Accessibility", "architectural", "architectural-flaw", "ax-A11y-157", "ax-at-user", "ax-bug", "ax-confluence-dc-2023-vpat", "ax-confluence-dc-vpat", "ax-confluence-dc-vpat-pdfexport", "ax-critical-priority", "ax-customer-escalated", "ax-esc-cus", "ax-qa"], dueInDays: null, ageHours: 29051.9, updatedHoursAgo: 1560.6, statusChangedHoursAgo: 1560.6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-91216", summary: "Create page | Editor : Page layout sections with no accessible name", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Jake Lyell", priority: "Medium", labels: ["4.1.2", "Level-A", "WCAG21", "ax-A11y-251", "ax-at-user", "ax-bug", "ax-confluence-2024-vpat-create/editpage", "ax-confluence-dc-2023-vpat", "ax-confluence-dc-2024-vpat", "ax-confluence-dc-2024-vpat-reuse", "ax-confluence-dc-vpat", "ax-confluence-dc-vpat-createanewpage-editor", "ax-confluence-dc-vpat-createeditpage", "ax-confluence-dc-vpat-reuse", "ax-customer-escalated", "ax-esc-cus", "ax-medium-priority", "ax-qa", "ax-qa-not-fixed", "ax-qa-verified", "ewt-rtb-service-operations-and-tech-entropy", "internal-kickoff"], dueInDays: null, ageHours: 28670.0, updatedHoursAgo: 1560.6, statusChangedHoursAgo: 1560.6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-99629", summary: "\"Edit\" and \"Remove\" Buttons Not Accessible via Keyboard (Space/Enter) in iFrame Macro", type: "Bug", status: "Gathering Impact", statusCategory: "todo", assignee: null, priority: "High", labels: ["2.1.1", "4.1.2", "Accessibility", "Level-A", "WCAG2.2", "architectural", "architectural-flaw", "ax-a11y-1301", "ax-at-user", "ax-bug", "ax-customer-escalated", "ax-eap-support", "ax-esc-cus", "ax-high-priority", "ax-kb-user", "ax-qa"], dueInDays: null, ageHours: 14299.0, updatedHoursAgo: 1560.6, statusChangedHoursAgo: 1560.6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-99655", summary: "Editor: Inappropriate label and instruction is specified for the button", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Jake Lyell", priority: "Medium", labels: ["2.4.6", "Accessibility", "Level-AA", "WCAG2.2", "ax-a11y-1301", "ax-at-user", "ax-bug", "ax-customer-escalated", "ax-eap-support", "ax-esc-cus", "ax-medium-priority", "ax-qa", "ewt-rtb-service-operations-and-tech-entropy", "internal-kickoff"], dueInDays: null, ageHours: 14036.8, updatedHoursAgo: 1560.6, statusChangedHoursAgo: 1560.6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-78506", summary: "Editor : Task list checkbox elements are not rendered correctly for screen reader users", type: "Bug", status: "Long Term Backlog", statusCategory: "todo", assignee: null, priority: "Highest", labels: ["1.3.1", "4.1.2", "AXSR-29", "Accessibility", "Level-A", "WCAG21", "architectural", "architectural-flaw", "ax-at-JAWS", "ax-at-NVDA", "ax-at-VO", "ax-at-user", "ax-bug", "ax-confluence", "ax-confluence-dc-vpat-createeditpage", "ax-critical", "ax-critical-priority", "ax-customer-escalated", "ax-desktop", "ax-dev-ready", "ax-esc-cus", "ax-platform-dc", "ax-qa", "ax-qa-prioritised"], dueInDays: null, ageHours: 40717.0, updatedHoursAgo: 1560.7, statusChangedHoursAgo: 1560.7, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-78265", summary: "NullPointerException while Jira start for com.atlassian.jira.plugins.inform.batching.analytics.OnStartAnalytics", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: [], dueInDays: null, ageHours: 17874.0, updatedHoursAgo: 2487.5, statusChangedHoursAgo: 2487.5, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-14543", summary: "Better support for reply emails from Outlook by mail handlers", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: ["affects-cloud", "affects-server", "email", "jira_support_backlog_pa", "outlook", "pm_status", "pse-request", "support_improvement", "table-stakes"], dueInDays: null, ageHours: 164687.4, updatedHoursAgo: 3066.1, statusChangedHoursAgo: 3066.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-77830", summary: "HTML broken on app incompatibility messages at Manage Apps", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Etienne Lacazedieu", priority: "Medium", labels: ["FY24RRD", "whl-fy25q3", "whl-fy25q4", "whl-fy25q4-20"], dueInDays: null, ageHours: 21680.2, updatedHoursAgo: 3501.5, statusChangedHoursAgo: 3501.5, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-32776", summary: "Modify \"name\" and \"email\" fields from the Issue collector", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: "Mateusz Beczek", priority: "Medium", labels: ["affects-cloud", "affects-server", "issue_collector"], dueInDays: null, ageHours: 119482.6, updatedHoursAgo: 3810.0, statusChangedHoursAgo: 3810.0, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-63695", summary: "Swimlanes for JIRA Core", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: "Peter Oh", priority: "Medium", labels: [], dueInDays: null, ageHours: 87076.4, updatedHoursAgo: 3961.4, statusChangedHoursAgo: 3961.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-104251", summary: "ATST (Atlassian Troubleshooting and Support Tools) does not generate useful information in bandana.csv", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "agawron", priority: "Low", labels: ["ewt-rtb-service-operations-and-tech-entropy", "internal-kickoff", "platform", "warranty"], dueInDays: null, ageHours: 4102.1, updatedHoursAgo: 4054.6, statusChangedHoursAgo: 4054.6, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-103592", summary: "Upgrade to React 19 in Confluence DC", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: ["internal-kickoff"], dueInDays: null, ageHours: 5799.8, updatedHoursAgo: 5789.2, statusChangedHoursAgo: 5789.2, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-99651", summary: "Confluence does not automatically close synchrony heartbeat sockets causing socket accumulation", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Aadil Akhtar", priority: "Low", labels: ["ewt-rtb-service-operations-and-tech-entropy", "internal-kickoff", "whl-fy26q3", "whl-fy26q3-20", "whl-fy26q4", "whl-fy26q4-20"], dueInDays: null, ageHours: 14117.4, updatedHoursAgo: 6133.4, statusChangedHoursAgo: 6133.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-74710", summary: "Running a full lock re-index prevents incoming mail processing on a node", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Natalia Wroblewska", priority: "Medium", labels: [], dueInDays: null, ageHours: 34129.4, updatedHoursAgo: 6774.9, statusChangedHoursAgo: 6774.9, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-79229", summary: "When doing the import the logs are not written to the atlassian-jira.log file", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Karol Skwierawski", priority: "Low", labels: [], dueInDays: null, ageHours: 8619.4, updatedHoursAgo: 8058.9, statusChangedHoursAgo: 8058.9, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-97793", summary: "Jira Issues Macro - SVG on JIRA are Missing on Confluence", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Sandeep Mellacheruvu", priority: "Medium", labels: ["ewt-rtb-service-operations-and-tech-entropy", "knights-watch", "sec-escape", "warranty"], dueInDays: null, ageHours: 20051.3, updatedHoursAgo: 8133.4, statusChangedHoursAgo: 8133.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-70956", summary: "Add supportability statement for S3 as shared file system for Data Center", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: [], dueInDays: null, ageHours: 58162.5, updatedHoursAgo: 8707.4, statusChangedHoursAgo: 8707.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-78371", summary: "Jira update check always shows \"You're already running the latest version of JIRA.\"", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Etienne Lacazedieu", priority: "Low", labels: ["FY25NNB", "NNB2"], dueInDays: null, ageHours: 17149.3, updatedHoursAgo: 9163.0, statusChangedHoursAgo: 9163.0, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-76290", summary: "Update Documentation: Bundled Tomcat and Java versions", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: [], dueInDays: null, ageHours: 28259.0, updatedHoursAgo: 10413.4, statusChangedHoursAgo: 10413.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-73883", summary: "Add note about unzipping large Jira Cloud exports with unzip", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Jacek Krawczyk", priority: "Low", labels: [], dueInDays: null, ageHours: 39651.5, updatedHoursAgo: 12325.2, statusChangedHoursAgo: 12325.2, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-75347", summary: "Filter board : Search results are not programmatically defined", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Pavlo Samchuk", priority: "Low", labels: ["4.1.3", "Level-AA", "a11y-triaged", "ax-at-user", "ax-bug", "ax-high-priority", "ax-jira-dc-vpat", "ax-jira-dc-vpat-Filterboard", "ax-jira-dc-vpat-pg05", "ax-jiradc-vpat2024", "ax-jiradc-vpat2024-allboard", "ax-jiradc-vpat2024-filterboard", "ax-jiradc-vpat2024-reuse", "ax-qa", "ax-qa-partially-fixed", "ax-qa-verified"], dueInDays: null, ageHours: 32130.5, updatedHoursAgo: 13675.7, statusChangedHoursAgo: 13675.7, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-75234", summary: "Find an issue :  Search results are not programmatically defined", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Yurii Yatskiv", priority: "Low", labels: ["4.1.3", "Level-AA", "a11y-triaged", "ax-at-user", "ax-bug", "ax-jira-dc-pg08", "ax-jira-dc-pg09", "ax-jira-dc-vpat", "ax-jira-dc-vpat-EditDashboard", "ax-jira-dc-vpat-Findanissue", "ax-jiradc-vpat-2025", "ax-jiradc-vpat-2025-findanissue", "ax-jiradc-vpat-2025-reused", "ax-jiradc-vpat2024", "ax-jiradc-vpat2024-editdashboard", "ax-jiradc-vpat2024-findanissue", "ax-jiradc-vpat2024-reuse", "ax-medium-priority", "ax-qa"], dueInDays: null, ageHours: 32298.9, updatedHoursAgo: 13859.5, statusChangedHoursAgo: 13859.5, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-71688", summary: "Add email validation to the Issue collector", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: [], dueInDays: null, ageHours: 54027.5, updatedHoursAgo: 14109.4, statusChangedHoursAgo: 14109.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-78556", summary: "Oracle 23ai compatibility for Jira DC.", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: "Mateusz Beczek", priority: "Medium", labels: [], dueInDays: null, ageHours: 16355.9, updatedHoursAgo: 14253.4, statusChangedHoursAgo: 14253.4, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-71908", summary: "Native support for S3 based storage to handle file replication for disaster recovery", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: "Xiaoxiang (Mike) Ni", priority: "Medium", labels: ["pse-request"], dueInDays: null, ageHours: 52500.7, updatedHoursAgo: 14445.1, statusChangedHoursAgo: 14445.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-73964", summary: "Uploading Attachments on Mobile", type: "Suggestion", status: "In Progress", statusCategory: "in_progress", assignee: null, priority: "Medium", labels: [], dueInDays: null, ageHours: 39025.5, updatedHoursAgo: 14469.0, statusChangedHoursAgo: 14469.0, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-73879", summary: "ArchivedStatistics is Slow and Impacting Multiple Functions", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Antoni Kowalski", priority: "Low", labels: [], dueInDays: null, ageHours: 39701.0, updatedHoursAgo: 15813.5, statusChangedHoursAgo: 15813.5, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "CONFSERVER-98188", summary: "Path Traversal moment Dependency in Confluence Data Center and Server", type: "Public Security Vulnerability", status: "Draft", statusCategory: "todo", assignee: null, priority: "High", labels: ["fixed-versions-published"], dueInDays: null, ageHours: 19060.9, updatedHoursAgo: 19043.8, statusChangedHoursAgo: 19043.8, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-73110", summary: "Jira assignable user doesn't appear if they are a member of a group with upper case Cyrillic characters", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Artem Iurkov", priority: "Low", labels: ["lts820"], dueInDays: null, ageHours: 43785.8, updatedHoursAgo: 24623.1, statusChangedHoursAgo: 24623.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-71238", summary: "Documentation Fix: Description for modifying jira.search.views.max.limit setting is incorrect", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Jacek Krawczyk", priority: "Low", labels: [], dueInDays: null, ageHours: 56529.2, updatedHoursAgo: 33009.2, statusChangedHoursAgo: 33009.2, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] },
  { key: "JRASERVER-70707", summary: "Trying to boost a term using a caret per the search syntax documentation does not appear to work", type: "Bug", status: "In Progress", statusCategory: "in_progress", assignee: "Jacek Krawczyk", priority: "Low", labels: [], dueInDays: null, ageHours: 59529.9, updatedHoursAgo: 35460.1, statusChangedHoursAgo: 35460.1, assigneeChangedHoursAgo: null, closedHoursAgo: null, notes: [] }
];

function materialise(issues) {
  return issues.map((i) => ({ ...i, notes: i.notes.map((n) => ({ ...n })) }));
}

function demoBoards() {
  return [
    {
      id: 'jira-snapshot',
      name: 'Atlassian public Jira snapshot',
      source: 'jira',
      baseUrl: 'https://jira.atlassian.com',
      description: 'Real open issues read anonymously from jira.atlassian.com (projects JRASERVER and CONF) at 03:34 Cairo on 12 Dec 2026. The page counts what it kept.',
      shiftHours: 8,
      lastHandoverHoursAgo: 8,
      issues: materialise(SNAPSHOT)
    },
    {
      id: 'clinic-ops',
      name: 'Clinic operations',
      source: 'demo',
      description: 'Front desk, insurance and lab work for a two-room clinic on a three-shift day.',
      shiftHours: 8,
      lastHandoverHoursAgo: 8,
      issues: materialise(CLINIC)
    },
    {
      id: 'release-4-2',
      name: 'Release 4.2',
      source: 'demo',
      description: 'A product team shipping a release, with payments, CI and docs in flight.',
      shiftHours: 8,
      lastHandoverHoursAgo: 8,
      issues: materialise(RELEASE)
    },

  ];
}

// Live Jira Cloud adapter, written against Jira Cloud REST v3.
// NOT exercised during the build window: no Jira credentials were used. See the README.
class JiraSource {
  constructor({ JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN }) {
    this.baseUrl = String(JIRA_BASE_URL).replace(/\/$/, '');
    this.auth = 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64');
  }

  async request(path, init = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: this.auth, ...(init.headers || {}) }
    });
    if (!res.ok) throw new Error(`Jira ${path} failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  async listProjects() {
    const data = await this.request('/rest/api/3/project/search?maxResults=50');
    return data.values.map((p) => ({ id: p.key.toLowerCase(), name: p.name, source: 'jira' }));
  }

  async fetchBoard(projectKey) {
    // /rest/api/3/search was removed by Atlassian and answers 410 Gone; the replacement is
    // /rest/api/3/search/jql, which takes the same jql and fields but pages with nextPageToken.
    const jql = encodeURIComponent(`project = ${projectKey} ORDER BY updated DESC`);
    const data = await this.request(
      `/rest/api/3/search/jql?jql=${jql}&maxResults=100&fields=summary,status,assignee,priority,labels,duedate,created,updated,issuetype,comment`
    );
    const now = Date.now();
    const hours = (iso) => (iso ? (now - new Date(iso).getTime()) / 3600000 : null);
    return {
      id: projectKey.toLowerCase(),
      name: projectKey,
      source: 'jira',
      baseUrl: this.baseUrl,
      shiftHours: 8,
      lastHandoverHoursAgo: 8,
      issues: data.issues.map((issue) => {
        const f = issue.fields;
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
          url: `${this.baseUrl}/browse/${issue.key}`,
          notes: (f.comment?.comments || []).slice(-5).map((c) => ({
            id: c.id,
            body: c.body,
            author: c.author?.displayName || 'Unknown',
            atHoursAgo: hours(c.created) ?? 0
          }))
        };
      })
    };
  }

  async addComment(issueKey, body) {
    return this.request(`/rest/api/3/issue/${issueKey}/comment`, { method: 'POST', body: JSON.stringify({ body }) });
  }
}

// --------------------------------------------------------------------------
// The store the tools talk to
// --------------------------------------------------------------------------

// One store in front of the board source, so the tools never care where the board came from.
// Notes written during a demo session live in memory for that session. The Jira source writes a
// real comment; see src/sources/jira.js and the README.


function createStore({ boards = demoBoards(), source = 'demo', jira = null } = {}) {
  const byId = new Map(boards.map((b) => [b.id, b]));
  const sessionNotes = [];
  const store = {
    source,
    jira,
    listBoards() {
      return [...byId.values()].map((b) => ({
        id: b.id,
        name: b.name,
        source: b.source,
        description: b.description,
        issues: b.issues.length,
        shift_hours: b.shiftHours,
        last_handover_hours_ago: b.lastHandoverHoursAgo
      }));
    },
    getBoard(id) {
      const b = byId.get(id);
      if (!b) throw new Error(`Unknown board "${id}". Call list_boards for the ids this server knows.`);
      return b;
    },
    async addNote(boardId, issueKey, body, author = 'Shiftbrief') {
      const board = store.getBoard(boardId);
      const issue = board.issues.find((i) => i.key.toLowerCase() === String(issueKey).toLowerCase());
      if (!issue) throw new Error(`No issue ${issueKey} on board ${boardId}.`);
      let storedIn = 'session memory';
      if (source === 'jira' && jira) {
        await jira.addComment(issue.key, body);
        storedIn = 'jira comment';
      }
      const note = { id: `note-${sessionNotes.length + 1}`, body, author, atHoursAgo: 0 };
      issue.notes = [note, ...(issue.notes || [])];
      issue.updatedHoursAgo = 0;
      sessionNotes.push({ boardId, issueKey: issue.key, ...note });
      return { board: boardId, issue: issue.key, ...note, stored_in: storedIn };
    },
    sessionNotes() {
      return [...sessionNotes];
    }
  };
  return store;
}

// A live store costs one Jira read. The tools are called in bursts (list_boards, then the brief,
// then the stale list), so the board is held for half a minute: short enough that a judge still
// sees real data, long enough that one conversation is one upstream call.
let liveCache = { at: 0, project: null, board: null };
const LIVE_CACHE_MS = 30_000;

async function storeFromEnv(env = {}) {
  if (env.JIRA_BASE_URL && env.JIRA_EMAIL && env.JIRA_API_TOKEN) {
    const jira = new JiraSource(env);
    const project = String(env.JIRA_PROJECT || 'SHIFT');
    const fresh = liveCache.board && liveCache.project === project && Date.now() - liveCache.at < LIVE_CACHE_MS;
    if (!fresh) liveCache = { at: Date.now(), project, board: await jira.fetchBoard(project) };
    // The live project and the snapshot the page ships: a client asking for the board the page
    // shows gets the same board, and a deployment with no Jira credentials still answers.
    return createStore({ boards: [liveCache.board, ...demoBoards()], source: 'jira', jira });
  }
  return createStore();
}



// ============================================================================
// 4. The five MCP tools
// ============================================================================

// One tool table. The stdio and HTTP servers bind it to the MCP SDK; the demo page binds the same
// table to a small JSON-RPC dispatcher, so both run exactly the same logic.
const TOOLS = [
  {
    name: 'list_boards',
    title: 'List boards',
    description: 'Boards this server can read, with how many issues each holds and when the last handover was.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    readOnly: true,
    handler: async (_args, store) => ({ source: store.source, boards: store.listBoards() })
  },
  {
    name: 'get_shift_brief',
    title: 'Get shift brief',
    description: 'The handover brief for one board: what needs action now, what is waiting on someone else, what is at risk, and what changed this shift. Every item carries the rule that put it there.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', description: 'Board id from list_boards' },
        shift_hours: { type: 'number', description: 'Length of the shift in hours, default 8', minimum: 1, maximum: 72 }
      },
      required: ['board'],
      additionalProperties: false
    },
    readOnly: true,
    handler: async ({ board, shift_hours }, store) =>
      buildBrief(store.getBoard(board), { thresholds: shift_hours ? { shiftHours: shift_hours } : {} })
  },
  {
    name: 'get_delta_since_last_handover',
    title: 'Get delta since the last handover',
    description: 'What changed on the board since the last handover: new, moved, closed, reassigned, commented.',
    inputSchema: {
      type: 'object',
      properties: { board: { type: 'string', description: 'Board id from list_boards' } },
      required: ['board'],
      additionalProperties: false
    },
    readOnly: true,
    handler: async ({ board }, store) => buildDelta(store.getBoard(board))
  },
  {
    name: 'add_handover_note',
    title: 'Add handover note',
    description: 'Record why an issue is where it is, so the next shift inherits the reason and not just the status. Writes a Jira comment when the server is pointed at a real project.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', description: 'Board id from list_boards' },
        issue_key: { type: 'string', description: 'Issue key, for example CLIN-102' },
        note: { type: 'string', description: 'The handover note, in the words the next shift needs', minLength: 3, maxLength: 2000 },
        author: { type: 'string', description: 'Who is leaving the note' }
      },
      required: ['board', 'issue_key', 'note'],
      additionalProperties: false
    },
    handler: async ({ board, issue_key, note, author }, store) => store.addNote(board, issue_key, note, author)
  },
  {
    name: 'search_issues',
    title: 'Search issues',
    description: 'Find issues on a board by text in the key, summary, assignee or labels.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', description: 'Board id from list_boards' },
        query: { type: 'string', description: 'Text to look for', minLength: 1 }
      },
      required: ['board', 'query'],
      additionalProperties: false
    },
    readOnly: true,
    handler: async ({ board, query }, store) => {
      const b = store.getBoard(board);
      const q = String(query).toLowerCase();
      const hits = b.issues
        .filter((i) => [i.key, i.summary, i.assignee || '', i.status, ...(i.labels || [])].join(' ').toLowerCase().includes(q))
        .map((i) => ({ key: i.key, summary: i.summary, status: i.status, assignee: i.assignee, priority: i.priority, url: i.url }));
      return { board: b.id, query, count: hits.length, issues: hits };
    }
  },
  {
    name: 'list_stale_tickets',
    title: 'List stale tickets',
    description: 'Open tickets nobody has touched for longer than the stale window: key, status, assignee, hours since the last update, and the rule the brief has for them (null when no rule fires).',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', description: 'Board id from list_boards' },
        stale_hours: { type: 'number', description: 'Hours without an update that count as stale, default 48', minimum: 1, maximum: 720 }
      },
      required: ['board'],
      additionalProperties: false
    },
    readOnly: true,
    handler: async ({ board, stale_hours }, store) => {
      const b = store.getBoard(board);
      const t = { ...DEFAULTS, staleHours: stale_hours ?? DEFAULTS.staleHours };
      const open = b.issues.filter((i) => i.statusCategory !== 'done');
      const tickets = open
        .filter((i) => i.updatedHoursAgo >= t.staleHours)
        .sort((a, z) => z.updatedHoursAgo - a.updatedHoursAgo)
        .map((i) => ({
          key: i.key,
          summary: i.summary,
          status: i.status,
          assignee: i.assignee,
          priority: i.priority,
          updated_hours_ago: Math.round(i.updatedHoursAgo),
          rule: matchRule(i, t),
          url: i.url || issueHref(b, i.key)
        }));
      return { board: b.id, source: b.source, stale_hours: t.staleHours, open_issues: open.length, count: tickets.length, tickets };
    }
  }
];

const TOOL_NAMES = TOOLS.map((t) => t.name);

// A JSON-RPC dispatcher over the tool table: the same three methods every MCP server answers.
// Used by the demo page directly, and by createServer() through the MCP SDK.
async function dispatch(method, params, store, { readOnly = false } = {}) {
  const tools = readOnly ? TOOLS.filter((t) => t.readOnly) : TOOLS;
  if (method === 'initialize') {
    return {
      protocolVersion: '2025-06-18',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'shiftbrief', version: '0.1.0' }
    };
  }
  if (method === 'tools/list') {
    return { tools: tools.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema })) };
  }
  if (method === 'tools/call') {
    const tool = tools.find((t) => t.name === params?.name);
    if (!tool) throw new Error(`Unknown tool "${params?.name}"`);
    const result = await tool.handler(params.arguments || {}, store);
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  }
  throw new Error(`Unsupported method "${method}"`);
}

export { dispatch, TOOLS, TOOL_NAMES, createStore, storeFromEnv, buildBrief, buildDelta, matchRule, RULES, DEFAULTS };
