// The bridge exposes the public demo brief to callers from other agentic sites.
// It intentionally returns only the seeded demo result; no private page state exists.
import { buildBrief, createStore } from '../shiftbrief.js';
const store = createStore();
const boards = store.listBoards();
const byId = new Map(boards.map((b) => [b.id, b]));
const CALLERS = ['https://tasleem-handover.vercel.app', 'https://shiftrelay-seven.vercel.app', 'https://mohamed-oda245.github.io', 'https://the5vs-lane-demos.vercel.app'];
export function registerActions(actions) {
  actions.register({
    name: 'get_shift_brief',
    description: 'Read a rule-based shift handover brief for one board. jira-snapshot is a real anonymous snapshot of public Jira projects (JRASERVER and CONF) taken 12 Dec 2026; clinic-ops and release-4-2 are fictional demo data. The board above is read live from Jira Cloud through the site's own server route, with the token held server-side; this snapshot is the fallback.',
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
