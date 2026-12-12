// Load a peer's published agent network from that peer's own origin and run its front
// agent in this tab. The point is the direction the entry did not show before: instead of
// another site calling us, we take a named network definition from a second origin,
// validate it here, and execute it locally.
//
// What crosses the wire: two file reads from the peer's origin (its manifest and its
// network JSON). Nothing is sent to the peer's server, no model is called, and the
// handover brief on this page never depends on any of it.
//
// The peer below is on the organizers' published list, and its own manifest says other
// agent sites may run this network and read its public facts:
//   https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/agentic_websites.md

export const PEERS = [
  {
    id: "ankommen-bank",
    label: "Ankommen Bank",
    origin: "https://ankommen-bank.pages.dev",
    manifestUrl: "https://ankommen-bank.pages.dev/agent-manifest.json",
    terms:
      "Their manifest's peer policy: \u201cLocal agents and page-local actions only. Other agent sites may run this network and read its public facts.\u201d",
    listedAt:
      "https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/agentic_websites.md"
  }
];

export function peerById(id) {
  return PEERS.find((peer) => peer.id === id) || PEERS[0];
}

/** Resolve {placeholder} strings the way the network's own commondefs declare them. */
export function resolvePlaceholders(text, strings = {}) {
  return String(text || "").replace(/\{([a-z0-9_]+)\}/gi, (whole, key) =>
    Object.prototype.hasOwnProperty.call(strings, key) ? String(strings[key]) : whole
  );
}

/** Structural checks on the peer's own files. Anything wrong stops the run. */
export function validatePeerNetwork(manifest, network, networkUrl) {
  const problems = [];
  if (!manifest || typeof manifest !== "object") problems.push("their manifest is not a JSON object");
  if (!network || typeof network !== "object") problems.push("their network file is not a JSON object");
  if (problems.length) return problems;
  const declared = Array.isArray(manifest.networks) ? manifest.networks : [];
  if (!declared.length) problems.push("their manifest declares no networks");
  const agents = Array.isArray(network.tools) ? network.tools.filter((t) => t && t.name && t.function) : [];
  if (!agents.length) problems.push(`${networkUrl} declares no agents`);
  const front = declared[0] && declared[0].front_man;
  if (!front) problems.push("their manifest names no front agent");
  else if (!agents.some((a) => a.name === front)) problems.push(`front agent \u201c${front}\u201d is not one of the declared agents`);
  for (const agent of agents) {
    if (!agent.instructions) problems.push(`agent ${agent.name} declares no instructions`);
  }
  return problems;
}

/** Read the peer's manifest and the named network from the peer's origin. */
export async function loadPeerNetwork(peer, { fetchImpl = fetch } = {}) {
  const manifestResponse = await fetchImpl(peer.manifestUrl, { cache: "no-store", mode: "cors" });
  if (!manifestResponse.ok) throw new Error(`their manifest answered ${manifestResponse.status}`);
  const manifest = await manifestResponse.json();
  const declared = (manifest.networks || [])[0];
  if (!declared || !declared.name) throw new Error("their manifest declares no named network");
  const file = declared.hocon || declared.network_file || `${declared.name}.network.json`;
  const networkUrl = new URL(file, `${peer.origin}/`).href;
  const networkResponse = await fetchImpl(networkUrl, { cache: "no-store", mode: "cors" });
  if (!networkResponse.ok) throw new Error(`their network file answered ${networkResponse.status}`);
  const body = await networkResponse.text();
  let network;
  try {
    network = JSON.parse(body);
  } catch {
    throw new Error(`their network file at ${networkUrl} is not JSON`);
  }
  const problems = validatePeerNetwork(manifest, network, networkUrl);
  return { manifest, manifestUrl: peer.manifestUrl, network, networkUrl, bytes: body.length, problems, front: declared.front_man };
}

/** What their own instructions ask for before they can answer. */
export function requiredActions(instructions) {
  const found = String(instructions || "").match(/website_[a-z0-9_]+/gi) || [];
  return [...new Set(found.map((name) => name.toLowerCase()))];
}

/**
 * Run their front agent here: resolve its placeholders, take its own instructions, and
 * report the step it asks for. A step that needs an action their page hosts is named
 * plainly instead of being faked or silently skipped.
 */
export function runFrontAgentLocally(peer, loaded) {
  const { network, front } = loaded;
  const agents = Array.isArray(network.tools) ? network.tools : [];
  const agent = agents.find((a) => a.name === front) || agents[0];
  const strings = (network.commondefs || {}).replacement_strings || {};
  const instructions = resolvePlaceholders(agent.instructions || "", strings);
  const declaredTools = Array.isArray(agent.tools) ? agent.tools : [];
  const actions = requiredActions(instructions);
  const trace = [
    `peer: ${peer.label} (${peer.origin})`,
    `manifest loaded from ${loaded.manifestUrl}`,
    `network \u201c${network.name || (network.metadata && network.metadata.name) || front}\u201d loaded from ${loaded.networkUrl} (${loaded.bytes} bytes)`,
    `validated here: ${agents.length} agent(s), front agent \u201c${front}\u201d present, instructions present`,
    `front agent \u201c${agent.name}\u201d initialised in this tab with its own instructions (${instructions.length} characters, placeholders resolved from their commondefs)`,
    `no model was called and no request went to their server beyond the two files`
  ];
  let answer;
  if (actions.length) {
    trace.push(`its first step asks for ${actions[0]}, which their own page serves; this run stops at that step rather than calling them`);
    answer =
      `\u201c${agent.name}\u201d from ${peer.label} is loaded and running here. ` +
      `Its first step needs ${actions[0]}, which lives on ${peer.origin}, so this local run stops at that step. ` +
      `Ask the question on their site for a full answer.`;
  } else if (declaredTools.length) {
    trace.push(`its first step asks for ${declaredTools[0]}, another agent in their network; this run stops at that step`);
    answer =
      `\u201c${agent.name}\u201d from ${peer.label} is loaded and running here. ` +
      `Its first step hands off to ${declaredTools[0]}, which lives in their network, so this run stops at that step.`;
  } else {
    const scope = instructions.split(/\n+/).find((line) => line.trim().length > 40) || instructions;
    answer = `\u201c${agent.name}\u201d from ${peer.label} is loaded and running here. Its declared scope: ${scope.trim()}`;
  }
  return { trace, answer, agent: agent.name, instructions };
}

/** Wire the section: consent first, then load, validate and run. */
export function initPeerRun(doc = document) {
  const peer = peerById("ankommen-bank");
  const terms = doc.querySelector("#peer-terms");
  const loadBtn = doc.querySelector("#peer-load");
  const status = doc.querySelector("#peer-status");
  const traceEl = doc.querySelector("#peer-trace");
  const modal = doc.querySelector("#peer-consent");
  const preview = doc.querySelector("#peer-preview");
  const allow = doc.querySelector("#peer-allow");
  const decline = doc.querySelector("#peer-decline");
  if (!loadBtn || !status || !modal) return;

  if (terms) terms.textContent = `${peer.terms} Listed at ${peer.listedAt}.`;
  loadBtn.textContent = `Load ${peer.label}'s network`;

  const fail = (message) => {
    if (traceEl) {
      traceEl.hidden = true;
      traceEl.textContent = "";
    }
    status.textContent = `Not loaded: ${message}. Nothing else happened; the handover brief above is unaffected.`;
  };

  loadBtn.addEventListener("click", () => {
    preview.textContent =
      `Peer: ${peer.label} (${peer.origin})\n` +
      `Their manifest: ${peer.manifestUrl}\n` +
      `Their named network: resolved from that manifest and read from the same origin\n` +
      `What happens: this page reads those two files, checks them here, and runs their front agent in this tab.\n` +
      `What does not happen: no model call, no request to their server beyond those two files, and no data about you leaves this page.`;
    modal.showModal();
  });

  if (decline) decline.addEventListener("click", () => {
    modal.close();
    status.textContent = "Cancelled. Nothing was loaded and no request was made.";
  });

  if (allow) allow.addEventListener("click", async () => {
    modal.close();
    loadBtn.disabled = true;
    status.textContent = `Reading ${peer.label}'s manifest from ${peer.origin}\u2026`;
    try {
      const loaded = await loadPeerNetwork(peer);
      if (loaded.problems.length) {
        fail(`their network failed the checks here \u2014 ${loaded.problems.join("; ")}`);
        return;
      }
      const run = runFrontAgentLocally(peer, loaded);
      if (traceEl) {
        traceEl.hidden = false;
        traceEl.textContent = run.trace.join("\n");
      }
      status.textContent = run.answer;
    } catch (error) {
      fail(error && error.message ? error.message : String(error));
    } finally {
      loadBtn.disabled = false;
    }
  });
}
