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
        bucket: { type: 'string', enum: ['needs_action', 'waiting_on', 'at_risk', 'changed'], description: 'Optional: return only this group. Pass the group the question asks about so the reply stays small enough to read in one go.' },
        shift_hours: { type: 'number', minimum: 1, maximum: 72, description: 'Optional shift duration in hours.' }
      }
    },
    execute: ({ board, shift_hours, bucket }) => {
      const selected = resolveBoard(board);
      const brief = buildBrief(store.getBoard(selected.id), { thresholds: shift_hours ? { shiftHours: shift_hours } : {} });
      const wanted = String(bucket || '').trim();
      if (!wanted || !brief.groups || !Object.prototype.hasOwnProperty.call(brief.groups, wanted)) return brief;
      // One bucket keeps the reply inside the route's per-message clamp, so the model
      // reads the items themselves instead of a brief cut off after the counts.
      // Every count stays. The chat header sums counts to state the board total, so a
      // trimmed counts object made that header say "36 items in the brief" on a 40-item
      // board while the page said 40. Only the items are trimmed.
      return { ...brief, groups: { [wanted]: brief.groups[wanted] } };
    }
  });
}
