// Load a peer's published agent network from that peer's own origin, validate it here,
// and complete its front agent's first step in this tab. The point is the direction the
// entry did not show before: instead of another site calling us, we take a named network
// definition from a second origin, check it, and run the read its agent asks for locally,
// so a visitor ends up holding a real answer rather than a stop message.
//
// What crosses the wire: three reads from the peer's origin (its manifest, its network
// JSON, and the action module its own page and its own bridge both use). Nothing is sent
// to the peer's server, no model is called, and the handover brief on this page never
// depends on any of it.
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
    // Their one read, as their own page's action module and their own bridge both import
    // it. Their network's front agent asks for website_get_requirements, which is this
    // definition registered under their action name get_requirements.
    action: {
      module: "https://ankommen-bank.pages.dev/requirements-action.js",
      exportName: "RequirementsAction"
    },
    terms:
      "Their manifest's peer policy: \u201cLocal agents and page-local actions only. Other agent sites may run this network and read its public facts.\u201d",
    listedAt:
      "https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/agentic_websites.md"
  }
];

/** Human labels for the situation categories their action schema declares. */
const GROUP_LABELS = {
  eu: "EU, Iceland, Liechtenstein or Norway",
  ch: "Swiss citizen",
  non_eu: "non-EU citizen"
};
const ACTIVITY_LABELS = {
  employee: "employee",
  student: "student",
  self_employed: "self-employed",
  other: "other"
};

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

/** The front agent's own instructions with their placeholders resolved. */
export function frontAgentInstructions(loaded) {
  const agents = Array.isArray(loaded.network.tools) ? loaded.network.tools : [];
  const agent = agents.find((a) => a.name === loaded.front) || agents[0];
  const strings = (loaded.network.commondefs || {}).replacement_strings || {};
  return { agent, instructions: resolvePlaceholders((agent && agent.instructions) || "", strings) };
}

/**
 * Run their front agent here up to its first step. A step that needs an action their own
 * page serves is named plainly instead of being faked or silently skipped.
 */
export function runFrontAgentLocally(peer, loaded) {
  const { network, front } = loaded;
  const agents = Array.isArray(network.tools) ? network.tools : [];
  const { agent, instructions } = frontAgentInstructions(loaded);
  const declaredTools = Array.isArray(agent && agent.tools) ? agent.tools : [];
  const actions = requiredActions(instructions);
  const trace = [
    `peer: ${peer.label} (${peer.origin})`,
    `manifest loaded from ${loaded.manifestUrl}`,
    `network \u201c${network.name || (network.metadata && network.metadata.name) || front}\u201d loaded from ${loaded.networkUrl} (${loaded.bytes} bytes)`,
    `validated here: ${agents.length} agent(s), front agent \u201c${front}\u201d present, instructions present`,
    `front agent \u201c${agent.name}\u201d initialised in this tab with its own instructions (${instructions.length} characters, placeholders resolved from their commondefs)`,
    `no model was called and no request went to their server beyond those files`
  ];
  let answer;
  if (actions.length) {
    trace.push(
      peer.action
        ? `its first step asks for ${actions[0]}, which their own page serves; this run performs that read here instead of stopping at it`
        : `its first step asks for ${actions[0]}, which their own page serves; this run stops at that step rather than calling them`
    );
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

/** The situation categories their own action schema declares. */
export function situationOptions(definition) {
  const props = (definition && definition.inputSchema && definition.inputSchema.properties) || {};
  const choices = (key) => (Array.isArray(props[key] && props[key].enum) ? props[key].enum.slice() : []);
  return { step: choices("step"), group: choices("group"), activity: choices("activity") };
}

/**
 * The arguments for their read, taken from their own schema: the visitor's situation
 * where their schema allows it, and their schema's own first choice otherwise.
 */
export function chosenArgs(definition, situation = {}) {
  const props = (definition && definition.inputSchema && definition.inputSchema.properties) || {};
  const args = {};
  for (const key of Object.keys(props)) {
    const choices = Array.isArray(props[key].enum) ? props[key].enum : [];
    const wanted = situation[key];
    if (!choices.length) {
      if (wanted !== undefined) args[key] = wanted;
      continue;
    }
    args[key] = choices.includes(wanted) ? wanted : choices[0];
  }
  return args;
}

/**
 * Run the peer's own page-local read in this tab: their module, their definition, their
 * data. Nothing is posted anywhere; the call happens in this page's own JavaScript.
 */
export async function runPeerAction(peer, loaded, situation = {}, { importModule } = {}) {
  const action = peer.action;
  if (!action || !action.module) throw new Error("this peer declares no page-local action module");
  const load = importModule || ((url) => import(url));
  const module = await load(action.module);
  const ActionClass = module[action.exportName || "RequirementsAction"];
  if (!ActionClass || typeof ActionClass.definition !== "function") {
    throw new Error(`their module does not export ${action.exportName || "RequirementsAction"}`);
  }
  const definition = ActionClass.definition({});
  const args = chosenArgs(definition, situation);
  const result = definition.execute(args);
  if (!result || result.ok === false) {
    throw new Error((result && result.reason) || "their action returned no answer");
  }
  return { definition, args, result, moduleUrl: action.module };
}

/** What the visitor ends up holding: their facts, in the shape this page shows them. */
export function peerAnswer(run, { peer } = {}) {
  const result = run.result || {};
  const args = run.args || {};
  const documents = (Array.isArray(result.documents) ? result.documents : [])
    .map((doc) => (typeof doc === "string" ? doc : doc.en || doc.de || ""))
    .filter(Boolean);
  const seen = new Set();
  const sources = (Array.isArray(result.sources) ? result.sources : [])
    .filter((source) => source && /^https?:\/\//i.test(source.url || ""))
    .filter((source) => (seen.has(source.url) ? false : seen.add(source.url)))
    .map((source) => ({ title: source.title || source.url, url: source.url, quote: source.quote_de || source.quote || "" }));
  return {
    situation: {
      group: GROUP_LABELS[args.group] || args.group || "",
      activity: ACTIVITY_LABELS[args.activity] || args.activity || ""
    },
    title: result.title || "",
    summary: result.summary || "",
    deadline: result.deadline || null,
    documents,
    cost: result.cost || "",
    notes: (Array.isArray(result.notes) ? result.notes : []).filter((note) => typeof note === "string" && note.trim()),
    sources,
    checked: result.checked || "",
    city: result.city_name || result.city || "",
    actionName: (run.definition && run.definition.name) || "get_requirements",
    moduleUrl: run.moduleUrl || (peer && peer.action && peer.action.module) || ""
  };
}

function el(doc, tag, props = {}, children = []) {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === "style") node.setAttribute("style", value);
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) node.append(child);
  return node;
}

const LIST_STYLE = "margin:4px 0 10px;padding-left:20px;font:13px/1.5 system-ui,sans-serif;color:#162522";
const HEAD_STYLE = "margin:12px 0 2px;font:600 12px system-ui,sans-serif;letter-spacing:.04em;text-transform:uppercase;color:#4a5b55";
const BODY_STYLE = "margin:0 0 6px;font:13px/1.55 system-ui,sans-serif;color:#162522";

/** Show their facts as the finished answer the visitor keeps, with its provenance. */
export function renderPeerAnswer(doc, host, answer) {
  if (!host) return;
  host.textContent = "";
  const situation = [answer.situation.group, answer.situation.activity].filter(Boolean).join(" \u00b7 ");
  host.append(
    el(doc, "p", {
      style: "margin:0 0 8px;font:600 12px system-ui,sans-serif;letter-spacing:.04em;text-transform:uppercase;color:#4a5b55",
      text: `Their answer for a ${situation}${answer.city ? ` in ${answer.city}` : ""}`
    }),
    el(doc, "h3", { style: "margin:0 0 6px;font:600 16px/1.35 system-ui,sans-serif;color:#162522", text: answer.title })
  );
  if (answer.summary) host.append(el(doc, "p", { style: BODY_STYLE, text: answer.summary }));
  if (answer.deadline && answer.deadline.text) {
    host.append(el(doc, "h4", { style: HEAD_STYLE, text: "Deadline" }));
    const basis = answer.deadline.basis ? ` (${answer.deadline.basis})` : "";
    host.append(el(doc, "p", { style: BODY_STYLE, text: `${answer.deadline.text}${basis}` }));
  }
  if (answer.documents.length) {
    host.append(el(doc, "h4", { style: HEAD_STYLE, text: "Bring with you" }));
    host.append(el(doc, "ul", { style: LIST_STYLE }, answer.documents.map((doc_) => el(doc, "li", { text: doc_ }))));
  }
  if (answer.cost) {
    host.append(el(doc, "h4", { style: HEAD_STYLE, text: "Cost" }));
    host.append(el(doc, "p", { style: BODY_STYLE, text: answer.cost }));
  }
  if (answer.notes.length) {
    host.append(el(doc, "h4", { style: HEAD_STYLE, text: "Worth knowing" }));
    host.append(el(doc, "ul", { style: LIST_STYLE }, answer.notes.map((note) => el(doc, "li", { text: note }))));
  }
  if (answer.sources.length) {
    host.append(el(doc, "h4", { style: HEAD_STYLE, text: "Their sources" }));
    host.append(
      el(
        doc,
        "ul",
        { style: LIST_STYLE },
        answer.sources.slice(0, 4).map((source) =>
          el(doc, "li", {}, [
            el(doc, "a", { href: source.url, target: "_blank", rel: "noopener noreferrer", style: "color:#183f35", text: source.title })
          ])
        )
      )
    );
  }
  host.append(
    el(doc, "p", {
      style: "margin:10px 0 0;font:12px/1.5 system-ui,sans-serif;color:#5a6b65",
      text:
        `Their facts, checked ${answer.checked || "by them"}: read by their own ${answer.actionName} action, ` +
        `which ran in this tab from ${answer.moduleUrl}. Their agent's last step, phrasing the reply with a language model, ` +
        `is not run here: no model was called and nothing about you was sent. The handover brief above is unaffected.`
    })
  );
  host.hidden = false;
}

/** Wire the section: consent first, then load, validate and complete their first step. */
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

  // The visitor's situation, from the categories their own action schema declares. Built
  // here rather than in the page markup, so the section still works if this module is the
  // only thing that changed.
  const situation = { group: "non_eu", activity: "employee", step: "" };
  const picker = el(doc, "div", {
    id: "peer-situation",
    style: "display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin:0 0 10px;font:12.5px system-ui,sans-serif;color:#3a4a44"
  });
  const selectStyle = "font:12.5px system-ui,sans-serif;padding:4px 6px;border:1px solid #c8cfc9;border-radius:4px;background:white;color:#162522";
  const makeSelect = (label, key, options) => {
    const id = `peer-${key}`;
    const select = el(
      doc,
      "select",
      { id, style: selectStyle },
      options.map((value) => el(doc, "option", { value, text: (key === "group" ? GROUP_LABELS[value] : ACTIVITY_LABELS[value]) || value }))
    );
    select.value = situation[key];
    select.addEventListener("change", () => {
      situation[key] = select.value;
    });
    return el(doc, "label", { for: id, style: "display:flex;gap:6px;align-items:center" }, [
      el(doc, "span", { text: label }),
      select
    ]);
  };
  picker.append(
    makeSelect("Situation", "group", ["non_eu", "eu", "ch"]),
    makeSelect("Activity", "activity", ["employee", "student", "self_employed", "other"]),
    el(doc, "span", {
      style: "color:#5a6b65",
      text: "Your situation only picks which of their published answers you get. Nothing about you leaves this page."
    })
  );
  loadBtn.closest("p").before(picker);

  const answerHost = el(doc, "div", {
    id: "peer-answer",
    style: "margin:10px 0 0;padding:12px 14px;border:1px solid #d8ddd6;border-left:3px solid #183f35;border-radius:4px;background:#fbfcfb"
  });
  answerHost.hidden = true;
  status.parentNode.after(answerHost);

  const fail = (message) => {
    if (traceEl) {
      traceEl.hidden = true;
      traceEl.textContent = "";
    }
    answerHost.hidden = true;
    answerHost.textContent = "";
    status.textContent = `Not loaded: ${message}. Nothing else happened; the handover brief above is unaffected.`;
  };

  loadBtn.addEventListener("click", () => {
    preview.textContent =
      `Peer: ${peer.label} (${peer.origin})\n` +
      `Their manifest: ${peer.manifestUrl}\n` +
      `Their named network: resolved from that manifest and read from the same origin\n` +
      `Their read: ${peer.action ? peer.action.module : "none declared"}\n` +
      `What happens: this page reads those files, checks the network here, and runs their front agent's first step (their own read action) in this tab, so you keep the answer it returns.\n` +
      `What their script can do: it runs in this page itself, not in a sandbox. It is loaded only after you allow it, and it can make network requests and read what this page keeps in your browser, so only load a peer you trust.\n` +
      `What this page does not do: no model is called, and nothing about you is sent to their server beyond those three file reads.`;
    modal.showModal();
  });

  if (decline) decline.addEventListener("click", () => {
    modal.close();
    status.textContent = "Cancelled. Nothing was loaded and no request was made.";
  });

  if (allow) allow.addEventListener("click", async () => {
    modal.close();
    loadBtn.disabled = true;
    answerHost.hidden = true;
    answerHost.textContent = "";
    status.textContent = `Reading ${peer.label}'s manifest from ${peer.origin}\u2026`;
    try {
      const loaded = await loadPeerNetwork(peer);
      if (loaded.problems.length) {
        fail(`their network failed the checks here \u2014 ${loaded.problems.join("; ")}`);
        return;
      }
      const run = runFrontAgentLocally(peer, loaded);
      const trace = run.trace.slice();
      if (!peer.action) {
        if (traceEl) {
          traceEl.hidden = false;
          traceEl.textContent = trace.join("\n");
        }
        status.textContent = run.answer;
        return;
      }
      const asks = requiredActions(run.instructions);
      status.textContent = `Their network passed the checks here. Running their own read in this tab\u2026`;
      const action = await runPeerAction(peer, loaded, situation);
      trace.push(
        `their instructions ask for ${asks.length ? asks[0] : "their read"}; their own action module declares it as ${action.definition.name}`,
        `read their action module from ${action.moduleUrl} and executed ${action.definition.name}(${JSON.stringify(action.args)}) in this tab`,
        `their action returned ${JSON.stringify(action.result).length} bytes of their public facts (checked ${action.result.checked || "n/a"})`,
        `their last step, phrasing the reply with a language model, is not run here`
      );
      if (traceEl) {
        traceEl.hidden = false;
        traceEl.textContent = trace.join("\n");
      }
      const answer = peerAnswer(action, { peer });
      renderPeerAnswer(doc, answerHost, answer);
      status.textContent =
        `Their front agent's read ran here for a ${answer.situation.group} \u00b7 ${answer.situation.activity}. ` +
        `Below is what their own action returned; the handover brief above is unaffected.`;
    } catch (error) {
      fail(error && error.message ? error.message : String(error));
    } finally {
      loadBtn.disabled = false;
    }
  });
}
