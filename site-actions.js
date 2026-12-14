// Browser actions for ShiftRelay. The first prototype exposes only a read-only brief.
import { buildBrief, createStore } from './shiftbrief.js';
const store = createStore();
const boards = store.listBoards();
const byId = new Map(boards.map((b) => [b.id, b]));
const GROUPS = ['needs_action', 'waiting_on', 'at_risk', 'changed'];

// A title cut mid-word ("PDF export does not preserve acc") reads as carelessness on the
// page, so cut at the last whole word inside the budget and mark the cut.
function short(text, max) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const space = cut.lastIndexOf(' ');
  const kept = space > max * 0.5 ? cut.slice(0, space) : cut;
  return kept.replace(/[,;:.\-\u2013\u2014]+$/, '') + '\u2026';
}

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
    description: 'Read the current deterministic handover brief for one of the boards this page publishes: the real anonymous Jira snapshot or one of the two fictional demo boards. Returns all four groups with their items and counts on every call. Call when the visitor asks what needs action, is waiting, at risk or changed this shift. Use a board id from the enum. This does not read or write a live Jira.',
    effect: 'read',
    inputSchema: {
      type: 'object', additionalProperties: false,
      required: ['board'],
      properties: {
        board: { type: 'string', enum: boards.map((board) => board.id), description: 'Board ID: jira-snapshot, clinic-ops or release-4-2.' },
        shift_hours: { type: 'number', minimum: 1, maximum: 72, description: 'Optional shift duration in hours.' }
      }
    },
    execute: ({ board, shift_hours }) => {
      const selected = resolveBoard(board);
      const brief = buildBrief(store.getBoard(selected.id), { thresholds: shift_hours ? { shiftHours: shift_hours } : {} });
      // Every group goes to the model on every call. A payload carrying one group let the
      // model report the groups it was not given as empty, which contradicted the counts
      // printed on the page. A group the brief cannot supply gets a null count and a line
      // in coverage, so the answer has to say it has no data rather than report zero.
      //
      // The payload is compact on purpose. The page's model reads tool results through a
      // prompt budget that cuts them at 3,500 characters (runtime/local-router.js,
      // MAX_TOOL_CHARS), and the full brief serialises to about 15,000, so the model used
      // to receive roughly 15 of the 36 items and rightly reported the list as truncated.
      // One line per item — key, rule, a short title — carries all four groups, counts and
      // all, in about 3,000 characters.
      const groups = {};
      const counts = {};
      const missing = [];
      for (const name of GROUPS) {
        const items = brief.groups && Array.isArray(brief.groups[name]) ? brief.groups[name] : null;
        groups[name] = items
          ? items.map((item) => `${item.key}|${item.rule}|${short(item.summary, 34)}`)
          : [];
        counts[name] = items ? items.length : null;
        if (!items) missing.push(name);
      }
      // The board totals the page itself prints, so a question about how many issues were
      // read can be answered from the payload instead of inferred from the four counts.
      const read = Array.isArray(store.getBoard(selected.id).issues) ? store.getBoard(selected.id).issues.length : null;
      const kept = GROUPS.reduce((n, name) => n + (typeof counts[name] === 'number' ? counts[name] : 0), 0);
      return {
        board: { id: selected.id, name: selected.name },
        totals: { read, kept, none: typeof read === 'number' ? read - kept : null },
        counts,
        groups,
        coverage: missing.length
          ? 'No data for ' + missing.join(', ') + '. Say you have no data for those groups rather than reporting zero.'
          : 'All four groups are included with their items, one line each as key|rule|title.'
      };
    }
  });
}
