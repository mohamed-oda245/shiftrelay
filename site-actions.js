// Browser actions for ShiftRelay. The first prototype exposes only a read-only brief.
import { buildBrief, createStore } from './shiftbrief.js';
const store = createStore();
const boards = store.listBoards();
const byId = new Map(boards.map((b) => [b.id, b]));
export function registerActions(actions) {
  actions.register({
    name: 'get_shift_brief',
    description: 'Read the current deterministic handover brief for a seeded demo board. Call when the visitor asks what needs action, is waiting, at risk or changed this shift. Use a board id from the enum. This does not read or write a live Jira.',
    effect: 'read',
    inputSchema: {
      type: 'object', additionalProperties: false,
      required: ['board'],
      properties: {
        board: { type: 'string', enum: boards.map((board) => board.id), description: 'Exact board ID, one of the seeded demo boards.' },
        shift_hours: { type: 'number', minimum: 1, maximum: 72, description: 'Optional shift duration in hours.' }
      }
    },
    execute: ({ board, shift_hours }) => {
      const selected = byId.get(board);
      if (!selected) return { ok: false, reason: 'Unknown board.' };
      return buildBrief(store.getBoard(board), { thresholds: shift_hours ? { shiftHours: shift_hours } : {} });
    }
  });
}
