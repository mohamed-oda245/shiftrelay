# ShiftRelay

## Real Jira snapshot

In an anonymous Jira snapshot taken 12 Dec 2026 at 03:34 Cairo, 36 issues across Atlassian's JRASERVER and CONF projects were still In Progress and had not been updated for at least 48 hours; 27 in JRASERVER and 9 in CONF, 10 unassigned, 13 untouched for over a year, oldest unmoved since 25 Nov 2022. A point-in-time view of real tracker records, not a measured impact claim.

JQL (anonymous Jira REST):
- `project = JRASERVER AND status = "In Progress" AND updated <= -2d ORDER BY updated ASC`
- `project = CONF AND status = "In Progress" AND updated <= -2d ORDER BY updated ASC`

ShiftRelay is an Open Agentic Web prototype for shift handovers. It adapts the MIT-licensed [Shiftbrief source project](https://github.com/mohamed-oda245/shiftbrief), retaining its attribution and license.

## What it does

A shift handover often leaves the next person with a board but not the reason work is blocked, stale or urgent. ShiftRelay turns a board snapshot into four buckets, with a named rule and plain reason on each surfaced item. A separate caller website can request the same brief through a peer call that asks the visitor before contacting ShiftRelay.

This competition demo is not a measured customer deployment and makes no time-saving or outcome claim. The default board is a real anonymous snapshot of public Jira issues; the other two boards are clearly labelled fictional demo data. The board brief itself needs no model: it is rule-based and renders in the page. The on-page assistant answers every question from the page's own rules by default, with no model and no provider call. A visitor can switch on the site's model for free-form answers, and the site pays for that call; if it cannot answer, the rules answer and the badge says so. Visitors may add their own provider key instead; it stays in their browser and is sent only to their selected provider.

## Try the demo

1. Open the ShiftRelay page, choose `clinic-ops` or `release-4-2`, then select **Generate brief**.
2. Read the count summary and the reason on each card. The page also shows the changes recorded in the seeded demo since its prior handover.
3. Ask the on-page assistant about a board. The page's own rules answer every question, with no model involved, and the badge above the chat says so. Switch on **Use the site's model for free-form answers** above the chat if you want the site's model to write the answer.
4. Open the separate caller page and ask: “What needs action now on clinic-ops?” Review the consent card. **Allow** runs the peer query; **Decline** sends no request and returns no board data.

For a live project, this entry is not ready to connect: the source adapter has not been exercised against Jira. Do not put real patient or customer information into this prototype.

## What is grounded

The entry exposes one read-only browser action, `get_shift_brief`, backed by deterministic rules and the selected board. Each item has one bucket and includes its rule code and reason. A peer result comes from the same action. The page's own rules answer questions by default; the site's model, once the visitor switches it on, only picks a tool and words the answer: every fact comes from the action's result. The badge above the chat says what answered in every state, and says plainly when no model ran.

The source Shiftbrief project contains five MCP tools, including note-writing. The competition page and peer bridge deliberately expose only the read-only brief action. The original project's Jira adapter is present in the source code but has not been run against live Jira, and it is not connected to this demo.

## Rule order and thresholds

Rules run in order. A done issue is excluded. A blocked issue goes to waiting before other rules; a waiting status or label also goes there. Otherwise stale in-progress work goes to needs action, followed by idle high-priority work. Due-soon, unassigned critical and five-day stalled issues go to at risk. Remaining work updated inside the shift goes to changed. The first match wins, so an issue cannot appear in two buckets.

| Bucket | Rule | Condition |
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

`agent-manifest.json` publishes `llm_router.base_url` as the site-funded route, with `publisher_funded: true`. The page does not call it until the visitor switches the site's model on. With the switch off, which is how the page loads, the page's own rules answer every question and no request leaves the browser. With it on, the site pays for the call and the model writes the answer; if the route cannot answer, the turn finishes from the rules and the badge says the model did not answer. A visitor who brings a key is routed to the site's BYOK router instead.

The runtime names the route it used in the trace and in the badge above the chat: the model that answered, or a plain statement that no model ran. `runtime/local-router.js` holds the route and the tool protocol. The badge and the settings panel name the route the browser took, and never claim a model that did not answer.

## Interoperability

This repository holds the whole site: `index.html`, `app.js`, `site.js`, `runtime/`, `caller/` and `bridge/`, alongside the agent manifest, the generated networks and the build and test tooling. The caller is a different site origin. Its network points to the ShiftRelay front agent, and its manifest permits only the configured partner origin. The browser runtime asks for consent before fetching a peer's manifest or network. A rejected consent must not contact the peer. The normal build checker verifies the network and peer wiring; `tests-open-agentic.mjs` checks the caller path and decline behavior.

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
- With no key, a written answer needs Chrome's built-in model. On a browser that has none, the page runs no model: the brief still renders, and the assistant says plainly that it has no written answer until a provider key is added.
- Nothing is downloaded by this page. An earlier build offered a downloaded in-browser model; that route is not published here.
- Peer access is read-only. The caller cannot add notes, change boards or message anyone.
- The original Shiftbrief source includes an unexercised Jira adapter. This demo does not use it and is not itself a hosted MCP endpoint.
- The original Shiftbrief project is bilingual in its motivation, but this prototype's UI is English.

## Attribution and license

This is a separate competition adaptation of [mohamed-oda245/shiftbrief](https://github.com/mohamed-oda245/shiftbrief), retaining the original MIT license. See `LICENSE` and `BUILD_LOG.md`.
