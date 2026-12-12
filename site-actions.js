// Browser actions for ShiftRelay. The first prototype exposes only a read-only brief.
import { buildBrief, createStore } from './shiftbrief.js';
const store = createStore();
const boards = store.listBoards();
const byId = new Map(boards.map((b) => [b.id, b]));

// A caller may name a board loosely: "jira_snapshot", "snapshot", "the Jira board", or the
// board's own title. Resolve those to the published board, and fall back to the first board
// rather than failing a question outright.
function resolveBoard(requested) {
  const wanted = String(requested || "").trim().toLowerCase();
  if (!wanted) return boards[0];
  if (byId.has(wanted)) return byId.get(wanted);
  const normal = wanted.replace(/[\s_]+/g, "-");
  if (byId.has(normal)) return byId.get(normal);
  const aliases = { snapshot: "jira-snapshot", jira: "jira-snapshot", "jira-board": "jira-snapshot", "the-jira-board": "jira-snapshot", "real-board": "jira-snapshot", atlassian: "jira-snapshot", clinic: "clinic-ops", "clinic-operations": "clinic-ops", release: "release-4-2", "release-42": "release-4-2" };
  if (aliases[normal] && byId.has(aliases[normal])) return byId.get(aliases[normal]);
  const partial = boards.find((b) => normal.includes(b.id) || b.id.includes(normal) || normal.includes(String(b.name).toLowerCase().split(" ")[0]));
  return partial || boards[0];
}
export function registerActions(actions) {
  actions.register({
    name: 'get_shift_brief',
    description: 'Read the current deterministic handover brief for one of the boards this page publishes: the real anonymous Jira snapshot or one of the two fictional demo boards. Call when the visitor asks what needs action, is waiting, at risk or changed this shift. Use a board id from the enum. This does not read or write a live Jira.',
    effect: 'read',
    inputSchema: {
      type: 'object', additionalProperties: false,
      required: ['board'],
      properties: {
        board: { type: 'string', enum: boards.map((board) => board.id), description: 'Board ID: jira-snapshot, clinic-ops or release-4-2.' },
        shift_hours: { type: 'number', minimum: 1, maximum: 72, description: 'Optional shift duration in hours.' },
        bucket: { type: 'string', enum: ['needs_action', 'waiting_on', 'at_risk', 'changed'], description: 'Optional: return this bucket only, as {board, bucket, count, returned, more, items}. Omit it for the whole four-bucket brief.' },
        limit: { type: 'number', minimum: 1, maximum: 20, description: 'Optional: how many items a single-bucket read returns (default 12).' }
      }
    },
    execute: ({ board, shift_hours, bucket, limit }) => {
      const selected = resolveBoard(board);
      const brief = buildBrief(store.getBoard(selected.id), { thresholds: shift_hours ? { shiftHours: shift_hours } : {} });
      // An agent that asks about one bucket gets that bucket only, capped to what a model can
      // copy faithfully: a 36-item bucket is not something a small model can restate without
      // losing it, and a lost list reads to the visitor as "the board has nothing". The page
      // and the cross-origin caller ask without a bucket and still get the whole brief.
      if (!bucket) return brief;
      const all = brief.buckets[bucket] || [];
      const cap = Math.min(Math.max(Number(limit) || 12, 1), 20);
      const items = all.slice(0, cap);
      const total = Object.values(brief.counts || {}).reduce((sum, n) => sum + n, 0);
      return {
        board: brief.board,
        bucket,
        count: all.length,
        total,
        returned: items.length,
        more: Math.max(0, all.length - items.length),
        items
      };
    }
  });
}
