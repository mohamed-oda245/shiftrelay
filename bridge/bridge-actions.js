// The bridge exposes the public demo brief to callers from other agentic sites.
// It intentionally returns only the seeded demo result; no private page state exists.
import { buildBrief, createStore } from '../shiftbrief.js';
const store = createStore();
const boards = store.listBoards();
const byId = new Map(boards.map((b) => [b.id, b]));
const CALLERS = ['https://shiftrelay-seven.vercel.app', 'https://mohamed-oda245.github.io'];
export function registerActions(actions) {
  actions.register({
    name: 'get_shift_brief',
    description: 'Read a rule-based shift handover brief for one of the public seeded demo boards. The output contains fictional sample issue information; this is not connected to live Jira.',
    effect: 'read',
    availability: 'bridge',
    callerOrigins: CALLERS,
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['board'],
      properties: { board: { type: 'string', enum: boards.map((b) => b.id) } }
    },
    execute: ({ board }) => {
      if (!byId.has(board)) return { ok: false, reason: 'Unknown demo board.' };
      return buildBrief(store.getBoard(board));
    }
  });
}
