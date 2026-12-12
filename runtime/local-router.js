// local-router.js — the browser://local router: a real language model that runs
// inside the visitor's own browser, with no API key and no server.
// Added for the Open Agentic Web entry. See README.md in this folder.
//
// Three routes, tried in this order:
//   1. Chrome's built-in model, through the Prompt API (LanguageModel / window.ai),
//      when the browser has it ready.
//   2. A small instruction model downloaded once and run in a module worker with
//      WebGPU, or the CPU when there is no GPU adapter.
//   3. Nothing: chat() throws an error that tells the visitor to add a provider key
//      in ⚙ AI model settings.
//
// The router answers in the same shape as LlmClient.chat(), so the rest of the
// runtime cannot tell it apart from a hosted provider. Neither local runtime accepts
// OpenAI tool calls directly, so the agent's tools are described in the prompt and the
// model replies with one JSON object: a tool call, or an answer.

export const BROWSER_LOCAL_ROUTER = "browser://local";

// The model downloaded for route 2, and what each device costs.
export const LOCAL_MODEL = {
  id: "LiquidAI/LFM2.5-1.2B-Instruct-ONNX",
  label: "LFM2.5 1.2B Instruct",
  webgpu: { dtype: "q4f16", mb: 760 },
  wasm: { dtype: "q4", mb: 850 },
  license: "LFM Open License v1.0",
  licenseUrl: "https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-ONNX/blob/main/LICENSE",
};

// The module worker that holds the downloaded model, next to this file.
const WORKER_URL = new URL("./local-model-worker.js", import.meta.url).href;

// The most tokens one reply may take. The protocol asks for one small JSON object.
const MAX_NEW_TOKENS = 260;

// A tool result is cut to this many characters before it goes into the prompt, so a
// long brief cannot push the instruction out of a small model's context.
const MAX_TOOL_CHARS = 3500;

// True when a router URL names this in-browser route.
export function isBrowserLocalRouter(url) {
  return String(url || "").replace(/\/+$/, "") === BROWSER_LOCAL_ROUTER;
}

/**
 * Ask the browser for its built-in model.
 *
 * Chrome exposes it as LanguageModel (current) or window.ai.languageModel (older
 * builds). Only a model that is already on the device counts as ready: a downloadable
 * one would add a second large download on top of the one this page offers.
 *
 * :return: {kind: "ready"|"absent"|"downloadable", api, label, detail}
 */
export async function detectBuiltinModel() {
  const current = globalThis.LanguageModel;
  const legacy = globalThis.ai && globalThis.ai.languageModel;
  const api = current || legacy;
  if (!api) return { kind: "absent", detail: "This browser has no built-in model." };
  const label = "Chrome's built-in model (Gemini Nano)";
  try {
    if (typeof api.availability === "function") {
      const availability = await api.availability();
      if (availability === "available") return { kind: "ready", api, label };
      if (availability === "downloadable" || availability === "downloading") {
        return { kind: "downloadable", api, label, detail: "Chrome has a built-in model it has not downloaded yet." };
      }
      return { kind: "absent", detail: `The built-in model reports "${availability}".` };
    }
    if (typeof api.capabilities === "function") {
      const capabilities = await api.capabilities();
      if (capabilities && capabilities.available === "readily") return { kind: "ready", api, label };
      return { kind: "absent", detail: `The built-in model reports "${capabilities && capabilities.available}".` };
    }
  } catch (err) {
    return { kind: "absent", detail: `The built-in model could not be checked (${err && err.message ? err.message : err}).` };
  }
  return { kind: "absent", detail: "This browser has no built-in model." };
}

/**
 * Pick the device the downloaded model runs on: WebGPU when the browser has an
 * adapter, the CPU otherwise.
 */
async function detectDevice() {
  try {
    const adapter = navigator.gpu && await navigator.gpu.requestAdapter();
    if (adapter) return "webgpu";
  } catch {
    /* no WebGPU: the CPU route still works */
  }
  return "wasm";
}

/** One line naming a tool's arguments, for the prompt. */
function describeTool(fn) {
  const properties = (fn.parameters && fn.parameters.properties) || {};
  const required = new Set((fn.parameters && fn.parameters.required) || []);
  const parts = [];
  for (const [name, schema] of Object.entries(properties)) {
    const type = (schema && schema.type) || "string";
    parts.push(required.has(name) ? `${name}: ${type}` : `${name}?: ${type}`);
  }
  return `- ${fn.name}(${parts.join(", ")}) — ${String(fn.description || "").replace(/\s+/g, " ").slice(0, 220)}`;
}

/**
 * Build the messages the local model sees: the agent's own instructions, then the
 * tool protocol, then the conversation with tool results written out as text.
 */
export function buildLocalChat(system, tools, turns) {
  const toolLines = tools.map(describeTool).join("\n");
  const protocol = [
    "TOOL PROTOCOL",
    "You reply with exactly one JSON object and nothing else.",
    tools.length ? `Available tools:\n${toolLines}` : "No tools are available.",
    "To call a tool, reply: {\"tool\":\"<tool name>\",\"arguments\":{<arguments>}}",
    "To answer the visitor, reply: {\"answer\":\"<your answer>\"}",
    "Call a tool before you answer unless a tool result for the question is already in the conversation.",
    "Use only facts that appear in tool results or in the visitor's own words. If a fact is missing, say you do not know.",
  ].join("\n");
  const chat = [{ role: "system", content: `${system}\n\n${protocol}` }];
  for (const turn of turns) {
    if (turn.role === "assistant") {
      const call = Array.isArray(turn.tool_calls) && turn.tool_calls[0];
      const text = call
        ? `CALLED ${call.function.name} with ${call.function.arguments}`
        : String(turn.content || "");
      if (text) chat.push({ role: "assistant", content: text });
    } else if (turn.role === "tool") {
      const content = String(turn.content || "").slice(0, MAX_TOOL_CHARS);
      chat.push({ role: "user", content: `TOOL RESULT (${turn.name || "tool"}):\n${content}` });
    } else if (turn.role === "user") {
      chat.push({ role: "user", content: String(turn.content || "") });
    }
  }
  return chat;
}

/** The first complete JSON object in a reply, or null. */
function firstJsonObject(text) {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Read one reply from the local model.
 *
 * :param text: What the model wrote.
 * :param tools: The tools it may call, by name.
 * :return: {content} or {toolCall: {name, arguments}}.
 */
export function parseLocalReply(text, tools) {
  const known = new Set((tools || []).map((fn) => fn.name));
  const raw = String(text || "").trim();
  const body = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const object = firstJsonObject(body);
  if (object && typeof object === "object") {
    const named = object.tool || object.name || (object.function && object.function.name);
    if (typeof named === "string" && known.has(named)) {
      const args = object.arguments ?? object.args ?? object.parameters
        ?? (object.function && object.function.arguments) ?? {};
      return {
        toolCall: {
          name: named,
          arguments: typeof args === "string" ? args : JSON.stringify(args),
        },
      };
    }
    for (const key of ["answer", "content", "reply", "text"]) {
      if (typeof object[key] === "string" && object[key].trim()) return { content: object[key].trim() };
    }
  }
  // LFM2's own tool-call format, in case the model falls back to it.
  const native = /<\|tool_call_start\|>\s*\[([A-Za-z0-9_]+)\((.*?)\)\]/s.exec(body);
  if (native && known.has(native[1])) {
    const args = {};
    for (const pair of native[2].split(/,\s*(?=[A-Za-z_]\w*\s*=)/)) {
      const match = /^\s*([A-Za-z_]\w*)\s*=\s*([\s\S]*)$/.exec(pair);
      if (!match) continue;
      const value = match[2].trim().replace(/^["']|["']$/g, "");
      args[match[1]] = /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
    }
    return { toolCall: { name: native[1], arguments: JSON.stringify(args) } };
  }
  return { content: body.replace(/<\|[^|]*\|>/g, "").trim() };
}

/**
 * The in-browser router. One instance is shared by the runtime (see llm.js), so the
 * UI can show the same state the next message will use.
 */
export class BrowserLocalRouter {
  constructor() {
    this.state = "idle"; // idle | builtin | needs-download | downloading | ready | error
    this.detail = "";
    this.progress = 0;
    this.device = null;
    this.modelLabel = "";
    this.builtinApi = null;
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
    this.loading = null;
    this.listeners = new Set();
    this.sessions = new Map();
  }

  /** Subscribe to state changes. Returns an unsubscribe function. */
  onState(listener) {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  /** What the UI shows. */
  snapshot() {
    return {
      state: this.state,
      detail: this.detail,
      progress: this.progress,
      device: this.device,
      model: this.modelLabel,
      downloadMb: LOCAL_MODEL.webgpu.mb,
      license: LOCAL_MODEL.license,
      licenseUrl: LOCAL_MODEL.licenseUrl,
    };
  }

  _set(patch) {
    Object.assign(this, patch);
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  /**
   * Work out which route this browser can take, without downloading anything.
   * The UI calls this when the assistant mounts.
   */
  async probe() {
    if (this.state !== "idle") return this.snapshot();
    const builtin = await detectBuiltinModel();
    if (builtin.kind === "ready") {
      this.builtinApi = builtin.api;
      this._set({ state: "builtin", modelLabel: builtin.label, detail: "This browser runs its own model, so no key is needed." });
    } else {
      this._set({
        state: "needs-download",
        detail: builtin.detail || "This browser has no built-in model.",
      });
    }
    return this.snapshot();
  }

  /**
   * Get a route ready: the built-in model if the browser has one, otherwise the
   * downloaded model. Safe to call more than once; the work is shared.
   */
  async prepare() {
    if (this.state === "ready" || this.state === "builtin") return this.snapshot();
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const builtin = await detectBuiltinModel();
      if (builtin.kind === "ready") {
        this.builtinApi = builtin.api;
        this._set({ state: "builtin", modelLabel: builtin.label, detail: "This browser runs its own model, so no key is needed." });
        return this.snapshot();
      }
      await this._startWorker();
      return this.snapshot();
    })().catch((err) => {
      this._set({
        state: "error",
        detail: `The in-browser model could not start: ${err && err.message ? err.message : err}`,
      });
      return this.snapshot();
    }).finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  /** Start the module worker that downloads and runs the model. */
  async _startWorker() {
    if (this.worker) return;
    const device = await detectDevice();
    this._set({
      state: "downloading",
      progress: 0,
      device,
      detail: `Downloading ${LOCAL_MODEL.label} once for this browser (${device === "webgpu" ? LOCAL_MODEL.webgpu.mb : LOCAL_MODEL.wasm.mb} MB). It is cached after that.`,
    });
    const worker = new Worker(WORKER_URL, { type: "module" });
    this.worker = worker;
    worker.addEventListener("message", (event) => this._onWorkerMessage(event.data || {}));
    worker.addEventListener("error", (event) => {
      this._set({ state: "error", detail: `The in-browser model worker stopped: ${event.message || "no reason given"}` });
    });
    await new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
      worker.postMessage({
        type: "load",
        model: LOCAL_MODEL.id,
        device,
        dtype: device === "webgpu" ? LOCAL_MODEL.webgpu.dtype : LOCAL_MODEL.wasm.dtype,
      });
    });
  }

  _onWorkerMessage(message) {
    if (message.type === "progress") {
      const percent = Math.max(0, Math.min(100, Math.round((message.progress || 0) * 100)));
      this._set({ state: "downloading", progress: percent, detail: message.detail || `Downloading ${LOCAL_MODEL.label}: ${percent}%` });
      return;
    }
    if (message.type === "ready") {
      this._set({
        state: "ready",
        device: message.device || this.device,
        modelLabel: `${LOCAL_MODEL.label} (in this browser, ${message.device === "webgpu" ? "WebGPU" : "CPU"})`,
        detail: "The in-browser model is loaded. No key is needed.",
        progress: 100,
      });
      if (this._readyResolve) this._readyResolve();
      return;
    }
    if (message.type === "error") {
      const detail = message.message || "the worker reported an error";
      const waiting = message.id !== undefined ? this.pending.get(message.id) : null;
      if (waiting) {
        this.pending.delete(message.id);
        waiting.reject(new Error(detail));
      } else {
        this._set({ state: "error", detail: `The in-browser model could not load: ${detail}` });
        if (this._readyReject) this._readyReject(new Error(detail));
      }
      return;
    }
    const waiting = this.pending.get(message.id);
    if (waiting && message.type === "result") {
      this.pending.delete(message.id);
      waiting.resolve(String(message.text || ""));
    }
  }

  /** Run the model on one chat, through whichever route is ready. */
  async _generate(chat, signal) {
    if (signal && signal.aborted) throw new Error("The request was cancelled.");
    if (this.state === "builtin") return this._generateBuiltin(chat, signal);
    if (this.state !== "ready") {
      await this.prepare();
      if (this.state === "builtin") return this._generateBuiltin(chat, signal);
      if (this.state !== "ready") throw new Error(this.detail || "The in-browser model is not ready.");
    }
    const id = this.nextId++;
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const onAbort = () => {
        this.pending.delete(id);
        reject(new Error("The request was cancelled."));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      worker.postMessage({ type: "generate", id, messages: chat, maxNewTokens: MAX_NEW_TOKENS });
    });
  }

  /** Run the model on one chat through Chrome's built-in Prompt API. */
  async _generateBuiltin(chat, signal) {
    const api = this.builtinApi || (await detectBuiltinModel()).api;
    if (!api) throw new Error("This browser has no built-in model.");
    const system = chat.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
    const turns = chat.filter((m) => m.role !== "system");
    const last = turns.length ? turns[turns.length - 1] : { content: "" };
    const transcript = turns.slice(0, -1)
      .map((m) => `${m.role === "assistant" ? "ASSISTANT" : "VISITOR"}: ${m.content}`)
      .join("\n");
    const prompt = [transcript, `${last.role === "assistant" ? "ASSISTANT" : "VISITOR"}: ${last.content}`]
      .filter(Boolean).join("\n");
    const cacheKey = system;
    let session = this.sessions.get(cacheKey);
    if (!session) {
      session = await api.create({ initialPrompts: [{ role: "system", content: system }], temperature: 0 });
      this.sessions.set(cacheKey, session);
    }
    if (signal && signal.aborted) throw new Error("The request was cancelled.");
    return String(await session.prompt(prompt));
  }

  /**
   * Answer one model call, in the shape LlmClient.chat() returns.
   *
   * :param messages: The OpenAI-style messages the runner built.
   * :param tools: The tools this agent may call.
   * :return: {content, toolCalls, finishReason, usage, model}
   */
  async chat({ messages = [], tools = [], onContentDelta, signal } = {}) {
    // Nothing is downloaded on a send: a visitor who has not started the model gets the
    // step to take, not a surprise 760 MB transfer.
    if (this.state === "idle") await this.probe();
    if (this.state !== "ready" && this.state !== "builtin") {
      if (this.state === "error") {
        throw new Error(`${this.detail} Add a provider key in ⚙ AI model settings to chat, or open this page in Chrome.`);
      }
      throw new Error(`No model is running yet. In ⚙ AI model settings, select "Download the in-browser model (${LOCAL_MODEL.webgpu.mb} MB)" to run one here, or add your own provider key.`);
    }
    // render_cruse draws the answer's widgets; a small model handles it badly, so the
    // agent answers in words and the page still shows the brief itself.
    const toolList = tools
      .map((tool) => tool && tool.function)
      .filter((fn) => fn && fn.name && fn.name !== "render_cruse");
    const system = (messages.find((m) => m.role === "system") || {}).content || "You are a helpful agent.";
    const turns = messages.filter((m) => m.role !== "system");
    const alreadyUsedTools = turns.some((m) => m.role === "tool");

    let reply = await this._generate(buildLocalChat(system, toolList, turns), signal);
    let parsed = parseLocalReply(reply, toolList);

    // A small model sometimes answers before reading anything. Ask once more, plainly.
    if (!parsed.toolCall && !alreadyUsedTools && toolList.length) {
      const reminder = {
        role: "user",
        content: "You have not called a tool yet. Reply with one JSON object: {\"tool\":\"<tool name>\",\"arguments\":{...}}",
      };
      reply = await this._generate(buildLocalChat(system, toolList, [...turns, reminder]), signal);
      parsed = parseLocalReply(reply, toolList);
    }

    if (parsed.toolCall) {
      const toolCall = {
        id: `call_local_${this.nextId++}`,
        type: "function",
        function: { name: parsed.toolCall.name, arguments: parsed.toolCall.arguments },
      };
      return { content: "", toolCalls: [toolCall], finishReason: "tool_calls", usage: null, model: this.modelLabel };
    }
    const content = parsed.content || "";
    if (content && onContentDelta) onContentDelta(content);
    return { content, toolCalls: [], finishReason: "stop", usage: null, model: this.modelLabel };
  }
}

// One router for the page: the runtime asks it for answers, the UI shows its state.
export const localRouter = new BrowserLocalRouter();
