# ShiftRelay

## Real Jira snapshot

In an anonymous Jira snapshot taken 12 Dec 2026 at 03:34 Cairo, 36 issues across Atlassian's JRASERVER and CONF projects were still In Progress and had not been updated for at least 48 hours; 27 in JRASERVER and 9 in CONF, 10 unassigned, 13 untouched for over a year, oldest unmoved since 25 Nov 2022. A point-in-time view of real tracker records, not a measured impact claim.

JQL (anonymous Jira REST):
- `project = JRASERVER AND status = "In Progress" AND updated <= -2d ORDER BY updated ASC`
- `project = CONF AND status = "In Progress" AND updated <= -2d ORDER BY updated ASC`

ShiftRelay is an Open Agentic Web prototype for shift handovers. It adapts the MIT-licensed [Shiftbrief source project](https://github.com/mohamed-oda245/shiftbrief), retaining its attribution and license.

## What it does

A shift handover often leaves the next person with a board but not the reason work is blocked, stale or urgent. ShiftRelay turns a board snapshot into four groups, with the rule that put each item there and the reason in plain words. A separate caller website can request the same brief through a peer call that asks the visitor before contacting ShiftRelay.

This competition demo is not a measured customer deployment and makes no time-saving or outcome claim. The default board is a real anonymous snapshot of public Jira issues; the other two boards are clearly labelled fictional demo data. The board brief itself needs no model: it is rule-based and renders in the page. The on-page assistant answers with the page's own rules by default; a visitor can switch the site's model on for open questions, and when the model cannot answer the rules answer instead. The label above the chat says which one did.

## Try the demo

1. Open the ShiftRelay page, keep the real anonymous snapshot or choose `clinic-ops` or `release-4-2`, then select **Generate brief**.
2. Read the count summary and the reason on each card. The page also shows what changed on the board since its previous handover.
3. Ask the on-page assistant about a board. The site's model writes the answer, and the label above the chat says which path answered. Switch **Use the site's model for open questions** off if you want the page's own rules to answer every question instead.
4. Open the separate caller page and ask: “What needs action now on the Jira snapshot board?” Review the consent card. **Allow** runs the peer query; **Decline** sends no request and returns no board data.

For a live project, this entry is not ready to connect: the source adapter has not been exercised against Jira. Do not put real patient or customer information into this prototype.

## What is grounded

The entry exposes one read-only browser action, `get_shift_brief`, backed by deterministic rules and the selected board. Each item sits in one group and includes its rule code and reason. A peer result comes from the same action. The site's model writes the answer by default and only picks a tool and words it: every fact comes from the action's result. When the model cannot answer, the page's own rules write it instead, and the label above the chat says which path answered in every state.

The source Shiftbrief project contains six MCP tools, including note-writing. The public `/mcp` endpoint and the peer bridge expose only the read-only ones: the note-writing tool is filtered out before the tool list is served. The Jira adapter is what feeds the live board on this deployment.

## Rule order and thresholds

Rules run in order. A done issue is excluded. A blocked issue goes to waiting before other rules; a waiting status or label also goes there. Otherwise stale in-progress work goes to needs action, followed by idle high-priority work. Due-soon, unassigned critical and five-day stalled issues go to at risk. Remaining work updated inside the shift goes to changed. The first match wins, so an issue cannot appear in two groups.

| Group | Rule | Condition |
|---|---|---|
| Waiting on others | `blocked_status` | Status indicates blocked |
| Waiting on others | `waiting_label` | Status indicates waiting, or carries the waiting label |
| Needs action | `stale_in_progress` | In progress, no update for at least 48 hours |
| Needs action | `high_priority_idle` | High/Highest priority, in progress, unchanged longer than the shift |
| At risk | `due_soon` | Due within 3 days and not done |
| At risk | `unassigned_critical` | Highest priority, no assignee |
| At risk | `stalled_five_days` | In progress, unchanged for at least 120 hours |
| Changed | `updated_inside_window` | Updated within the selected shift window |

The thresholds and rule order are in `shiftbrief.js` and have unit tests.

## The network

The published network has two agents. `shiftrelay_assistant` is the front agent a visitor or another site talks to: it reads nothing itself, and hands the question to `shiftrelay_brief`. `shiftrelay_brief` reads the site's brief with the read-only `website_get_shift_brief` action, which the runtime adds from the manifest's `actions.agentTools`. Each agent carries an `allow` block (`to_downstream.sly_data` and `to_upstream.sly_data`, both empty), so nothing but the plain-language request passes down and the brief passes back up; no sly_data crosses in either direction.

## Models and routing

`agent-manifest.json` publishes `llm_router.base_url` as the site-funded route, with `publisher_funded: true`. The route is that base plus the OpenAI-compatible path, `https://shiftrelay-seven.vercel.app/api/llm/chat/completions`: a call to the bare base URL answers 404 because no handler sits there, which is the host answering, not the route being down. The page sends the question to this route by default, where the site pays for the call and the model writes the answer; switching the site's model off makes the page's own rules answer instead. If the route cannot answer, the turn finishes from the page's own rules and the label says the model did not answer. A visitor can switch the model off, and then the rules answer every question with no request leaving the browser. A visitor who brings a key is routed to the site's BYOK router instead.

The runtime names the route it used in the trace and in the label above the chat: the model that answered, or a plain statement that no model ran. `runtime/local-router.js` holds the route and the tool protocol. The label and the settings panel name the route the browser took, and never claim a model that did not answer.

## Interoperability

This repository holds the whole site: `index.html`, `app.js`, `site.js`, `runtime/`, `caller/` and `bridge/`, alongside the agent manifest, the generated networks and the build and test tooling. The caller is a different site origin. Its network points to the ShiftRelay front agent, and its manifest permits only the configured partner origin. The browser runtime asks for consent before fetching a peer's manifest or network. A rejected consent must not contact the peer. The normal build checker verifies the network and peer wiring; `tests-open-agentic.mjs` checks the caller path and decline behavior.

## The MCP endpoint

The site serves a live MCP endpoint at `https://tasleem-handover.vercel.app/mcp`: JSON-RPC 2.0 over
HTTP POST, no session, no model call, no key. It reads the same SHIFT board the page reads and runs
the same rule engine, so a client sees exactly what the page shows. The endpoint is read-only: the
note-writing tool is filtered out before the tool list is served.

Paste this into `.mcp.json` in a project (Claude Code) or `~/.cursor/mcp.json` (Cursor):

```json
{
  "mcpServers": {
    "shiftrelay": {
      "type": "http",
      "url": "https://tasleem-handover.vercel.app/mcp"
    }
  }
}
```

Then ask it, in plain words: "get the shift brief for the shift board" or "which tickets are stale?".
Two tools answer:

- `get_shift_brief({ board })`: the four groups, each item with the rule that put it there and the reason in plain words.
- `list_stale_tickets({ board, stale_hours })`: open tickets nobody has touched for longer than the window, default 48 hours, with hours since the last update and the rule the brief has for them.

`list_boards` first gives the board id. The three other read tools (`get_delta_since_last_handover`,
`search_issues`) are there too.

From a shell:

```bash
curl -s https://tasleem-handover.vercel.app/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_shift_brief","arguments":{"board":"shift"}}}'
```

GET on the same URL answers 405, because MCP here is POST only.

## Tests

```bash
npm test
npm run test:open-agentic
npm run check:network
npm run check:caller
```

`npm test` covers 17 rule and MCP tests. The interoperability suite covers approved cross-origin execution, the typed read action and a declined peer request with zero peer resolutions. The two network checks validate the entry and caller manifests and generated network files.

## Limits

- No customer or team data is connected. The default board is a real anonymous snapshot of public Jira, taken 12 Dec 2026; the other two boards are fictional demo data.
- No measured customer impact or time savings are claimed.
- With the site's model switched off, the page's own rules write every answer and nothing is sent to a provider. With it on, the site-funded route above answers; if that route cannot answer, the rules write the answer and the label says so.
- The page downloads nothing unless you open AI model settings and start the in-browser model: that fetches a 760 MB ONNX build of LFM2.5 1.2B (about 850 MB on the CPU route) into your browser. It is off until you start it, and the site-funded route above needs no download.
- Peer access is read-only. The caller cannot add notes, change boards or message anyone.
- GitHub Pages serves the runtime modules with a ten-minute cache (`cache-control: max-age=600`), so a label or badge can lag a change by up to ten minutes even when the file on `main` is correct. Reload, or wait ten minutes, before recording or judging what the page says.
- The Jira adapter is read-only and reads one project. The public MCP endpoint is bounded the same way the page is: a per-address window on tool calls, one board read per request at most, cached for half a minute.
- The original Shiftbrief project is bilingual in its motivation, but this prototype's UI is English.

## Attribution and license

This is a separate competition adaptation of [mohamed-oda245/shiftbrief](https://github.com/mohamed-oda245/shiftbrief), retaining the original MIT license. See `LICENSE` and `BUILD_LOG.md`.
