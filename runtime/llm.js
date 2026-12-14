// llm.js — the LlmClient intrinsic: an OpenAI-compatible chat-completions client.
// Changed by agentic-web. See README.md in this folder for what changed.

import { assertModelForRouter, normalizeModelName } from "./model.js";
import { isBrowserLocalRouter, localRouter, ruleBasedAnswer } from "./local-router.js";
import { ProviderError } from "./provider-error.js";
import { ProviderHttpError } from "./provider-http-error.js";

function hostOf(url) {
  try { return new URL(url).host; } catch { return url || "?"; }
}

// What the trace calls the in-browser route's endpoint.
const BROWSER_LOCAL_ENDPOINT = "browser://local (model runs in this browser)";

export function isMockResponse(configuredMock, routeKind, model) {
  return !!configuredMock || routeKind === "mock" || /neuro-san-mock/.test(model || "");
}

export function browserMockCompletion(messages = [], tools = []) {
  const called = new Set(messages.filter((m) => m?.role === "tool" && m.name).map((m) => m.name));
  const available = (tools || []).map((tool) => tool?.function).filter((fn) => fn?.name);
  const lastUser = [...messages].reverse().find((m) => m?.role === "user");
  const request = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content || "");
  const next = available.find((fn) => !called.has(fn.name) && fn.name === "shiftrelay_handover")
    || available.find((fn) => !called.has(fn.name) && (fn.name === "website_get_shift_brief" || fn.name === "get_shift_brief"));
  if (next) {
    const args = {};
    const schema = next.parameters || {};
    if (next.name === "render_cruse") {
      const toolResults = messages.filter((m) => m?.role === "tool").map((m) => String(m.content || ""));
      args.presentation = { version: 1, components: [{ kind: "report", markdown: toolResults.join("\n\n") || "Demo response" }] };
    } else if (next.name === "website_get_shift_brief" || next.name === "get_shift_brief") {
      const context = messages.map((m) => String(m.content || "")).join(" ");
      args.board = /release-4-2/i.test(context) ? "release-4-2" : "clinic-ops";
      if (schema.properties?.shift_hours) args.shift_hours = 8;
    } else if (next.name === "shiftrelay_handover") {
      args.request = request;
      args.request = /release-4-2/i.test(request) ? `Use release-4-2. ${request}` : `Use clinic-ops. ${request}`;
    } else {
      for (const name of schema.required || []) args[name] = request;
      for (const name of ["request", "inquiry", "search_terms", "query", "input"]) {
        if (schema.properties?.[name] || (schema.required || []).includes(name)) args[name] ??= request;
      }
    }
    return {
      content: "",
      toolCalls: [{
        id: `call_${next.name}`,
        type: "function",
        function: { name: next.name, arguments: JSON.stringify(args) },
      }],
      finishReason: "tool_calls",
      usage: null,
      model: "neuro-san-mock-browser",
    };
  }
  const results = messages.filter((m) => m?.role === "tool").map((m) => String(m.content || ""));
  // Keep the no-key interoperability demo readable. This is a deterministic
  // presentation stub for the published seeded boards, not a language model or
  // measured result. The tools and peer call still run normally and return data.
  const combined = results.join(" ");
  let content = "(mock) I have no grounded tool output to summarize for this request.";
  if (results.some(raw => /The user declined to contact|The user declined to send/i.test(raw))) {
    content = "You declined the request to contact ShiftRelay. No peer request or board data was sent. The seeded demo board is unchanged.";
  }
  for (const raw of results) {
    try {
      const parsed = JSON.parse(raw);
      const wrapped = parsed?.cruse === 1 ? parsed : parsed?.result?.cruse === 1 ? parsed.result : null;
      if (wrapped?.text) { content = wrapped.text; break; }
      if (/The user declined to contact|The user declined to send/i.test(raw)) continue;
      const result = parsed?.result || parsed;
      if (result?.buckets) {
        const board = result.board?.id || "demo board";
        const items = result.buckets.needs_action || [];
        content = items.length
          ? `${board} demo handover: ${items.map(i => `${i.key} needs action: ${i.why}`).join("; ")} Seeded fictional data, not live Jira.`
          : `${board} demo handover: no items are marked needs action now. Seeded fictional data, not live Jira.`;
        break;
      }
    } catch {}
  }
  return { content, toolCalls: [], finishReason: "stop", usage: null, model: "neuro-san-mock-browser" };
}

//
// In production this is @langchain/openai's ChatOpenAI pointed at a router base
// URL. Here it is a direct fetch to any OpenAI-compatible endpoint (LiteLLM,
// OpenRouter, vLLM, Ollama, Docker Model Runner, or the demo mock router). The
// BYOK key is never put in the URL and is sent only to the chosen router as
// Authorization.

export class LlmClient {
  constructor({ baseUrl, apiKey, trace, mock, publisherFunded }) {
    this.baseUrl = (baseUrl || "").replace(/\/$/, "");
    this.trace = trace;
    this.mock = !!mock;
    // A publisher-funded router is paid for by the site. It needs no key and
    // never receives the visitor's.
    this.publisherFunded = !!publisherFunded;
    this.apiKey = this.publisherFunded ? "" : apiKey || "";
  }

  // messages: [{role, content, tool_calls?, tool_call_id?, name?}]
  // tools: [{type:'function', function:{name, description, parameters}}]
  // onContentDelta: (text) => void  — streamed natural-language tokens
  async chat({ model, messages, tools, origin, parentSpan, onContentDelta, signal }) {
    model = normalizeModelName(model);
    // Rules by default. The site's model is a switch the visitor turns on (the page's own
    // control sets rulesOnly), so until then nothing here reaches the provider at all: the
    // page's own rules answer every question, and the trace says no model ran.
    if (this.rulesOnly) {
      const ruled = ruleBasedAnswer(messages, tools || []);
      const ruleSpan = this.trace?.start("model_call", {
        parent: parentSpan,
        origin,
        model,
        mock: false,
        routerHost: "the page's own rules",
        endpoint: "no network call",
        keySource: "none: rules answer by default",
        toolNames: (tools || []).map((t) => t.function.name),
      });
      this.trace?.end(ruleSpan, {
        finishReason: ruled.toolCalls.length ? "tool_calls" : "stop",
        toolCalls: ruled.toolCalls.map((t) => t.function.name),
        contentChars: ruled.content.length,
        usage: null,
        mock: false,
        verifiedReal: false,
        respModel: ruled.model,
        routeKind: "browser-rules",
      });
      return ruled;
    }
    // A real (non-mock) router with no API key: refuse rather than forward the
    // placeholder "demo" to a live provider (which returns a confusing 401). This
    // happens e.g. when a shared/reloaded URL keeps the proxy router but no saved
    // BYOK profile/key is available in this browser.
    // The in-browser route needs no key and no model name: it runs the model the
    // visitor's own browser provides or downloads, and reports which one answered.
    if (isBrowserLocalRouter(this.baseUrl)) {
      const localSpan = this.trace?.start("model_call", {
        parent: parentSpan,
        origin,
        model,
        mock: false,
        routerHost: "this browser",
        endpoint: BROWSER_LOCAL_ENDPOINT,
        keySource: "none: runs in this browser",
        toolNames: (tools || []).map((t) => t.function.name),
      });
      try {
        const local = await localRouter.chat({ messages, tools, onContentDelta, signal });
        // The site's rule-based answer is not a model, and the trace says so.
        const ruled = !localRouter.modelWasModel;
        this.trace?.end(localSpan, {
          finishReason: local.finishReason,
          contentChars: local.content.length,
          toolCalls: local.toolCalls.map((t) => t.function.name),
          usage: local.usage,
          mock: false,
          verifiedReal: !ruled,
          respModel: local.model,
          routeKind: ruled ? "browser-rules" : "browser-local",
        });
        return local;
      } catch (err) {
        this.trace?.fail(localSpan, err);
        throw err;
      }
    }
    if (!this.mock && !this.publisherFunded && (!this.apiKey || this.apiKey === "demo")) {
      throw new Error(`An AI provider key is required for ${hostOf(this.baseUrl) || "the configured provider"}. Open ⚙ AI model settings, paste your key, then select Save and start. Your key stays in this browser and is sent only to the configured provider.`);
    }
    // A site-funded route picks the model itself, so the model named in the network file
    // cannot make it refuse a request. Only a visitor's own provider needs a real name.
    if (!this.publisherFunded) assertModelForRouter(model, this.mock, hostOf(this.baseUrl));
    const span = this.trace?.start("model_call", {
      parent: parentSpan,
      origin,
      model,
      mock: this.mock,
      routerHost: hostOf(this.baseUrl),
      endpoint: `${this.baseUrl}/chat/completions`,
      keySource: this.publisherFunded ? "none: paid for by this site" : this.apiKey ? "local BYOK (not shown)" : "none",
      toolNames: (tools || []).map((t) => t.function.name),
    });

    const body = {
      model,
      messages,
      stream: true,
    };
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }

    // The route already timed out once in this turn: answer from the brief at once rather
    // than making the visitor wait through a second cap.
    if (this.publisherFunded && this._ruleOnly > 0) {
      this._ruleOnly -= 1;
      const ruled = ruleBasedAnswer(messages, tools || []);
      this.trace?.end(this.trace.start("model_call", { parent: parentSpan, origin, model, mock: false, routerHost: hostOf(this.baseUrl), keySource: "none: paid for by this site" }), {
        finishReason: ruled.toolCalls && ruled.toolCalls.length ? "tool_calls" : "stop",
        toolCalls: (ruled.toolCalls || []).map((t) => t.function.name),
        mock: false,
        verifiedReal: false,
        respModel: ruled.model,
        routeKind: "browser-rules",
        fallback: "route timed out earlier in this turn",
      });
      return ruled;
    }
    // A judge must never watch a spinner that does not end: cap the whole turn, then let the
    // publisher-funded fallback below answer from the page's own rules and say so.
    const turnCtl = this.publisherFunded ? new AbortController() : null;
    const turnTimer = turnCtl ? setTimeout(() => turnCtl.abort(new Error("turn timed out after 35s")), 35000) : null;
    const turnSignal = turnCtl ? turnCtl.signal : signal;
    try {
      if (this.baseUrl === "browser://mock") {
        signal?.throwIfAborted?.();
        const result = browserMockCompletion(messages, tools);
        if (result.content) {
          onContentDelta?.(result.content);
          this.trace?.update(span, { streamChunk: result.content });
        }
        this.trace?.end(span, {
          finishReason: result.finishReason,
          contentChars: result.content.length,
          toolCalls: result.toolCalls.map((t) => t.function.name),
          usage: null,
          mock: true,
          verifiedReal: false,
          respModel: result.model,
          routeKind: "browser-mock",
        });
        return result;
      }
      const headers = {
        "Content-Type": "application/json",
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      };
      if (hostOf(this.baseUrl) === "api.anthropic.com") {
        headers["anthropic-dangerous-direct-browser-access"] = "true";
      }
      // One retry when the site's shared route says it is busy: a visitor asking a real
      // question should not read "try again in a moment" on the first attempt when a second
      // attempt a second later would have answered. Every other failure keeps one attempt.
      const postOnce = () => fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: turnSignal,
      });
      const isSiteBusy = (response, text) =>
        this.publisherFunded
        && !response.ok
        && String(text || "").trim()
        && (response.headers.get("Content-Type") || "").startsWith("text/plain");
      // A canned question ("what needs action", "what is at risk") is answered exactly by
      // the page's own rules, so it must not spend a provider call: with a free-tier ceiling
      // every wasted call is a visitor who then reads a busy sentence.
      if (this.publisherFunded && isCannedQuestion(messages)) {
        const local = await localRouter.chat({ messages, tools: tools || [], onContentDelta, signal: turnSignal });
        const ruled = !localRouter.modelWasModel;
        this.trace?.end(span, {
          finishReason: local.finishReason,
          contentChars: local.content.length,
          toolCalls: local.toolCalls.map((t) => t.function.name),
          usage: local.usage,
          mock: false,
          verifiedReal: !ruled,
          respModel: local.model,
          routeKind: ruled ? "browser-rules" : "browser-local",
        });
        return local;
      }
      let resp = await postOnce();
      let refusal = resp.ok ? "" : await resp.clone().text().catch(() => "");
      if (isSiteBusy(resp, refusal)) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        this.trace?.update(span, { retry: "site-busy" });
        resp = await postOnce();
        refusal = resp.ok ? "" : await resp.clone().text().catch(() => "");
      }
      if (!resp.ok) {
        const txt = refusal || (await resp.text().catch(() => ""));
        // A publisher-funded router's plain-text refusal (its free allowance is used up, say)
        // is written for the visitor. It is an answer, not a failure: hand it back as this
        // turn's text so the chat shows one plain sentence, and mark the route so the badge
        // says the page's rules answered and the model did not. Never throw it.
        if (this.publisherFunded && txt.trim() && (resp.headers.get("Content-Type") || "").startsWith("text/plain")) {
          // Tagged, not returned: the page's own rules answer this question whenever they
          // can, and the busy sentence is only what the visitor sees when they cannot.
          const busy = new Error(txt.slice(0, 300).trim());
          busy.siteBusy = true;
          this.trace?.update(span, { httpStatus: resp.status, reason: busy.message.slice(0, 120) });
          throw busy;
        }
        // The visitor gets a short message that says what to do. The trace keeps the
        // provider's reply as it came.
        const httpError = ProviderHttpError.fromReply(resp.status, txt, this.baseUrl);
        this.trace?.update(span, {
          httpStatus: resp.status,
          responseText: httpError.body,
        });
        throw httpError;
      }

      const routeKind = resp.headers.get("X-Nsdeploy-LLM-Route") || "";
      const result = await this._readSse(resp, onContentDelta, span, turnSignal);
      if (turnTimer) clearTimeout(turnTimer);
      // The site-funded route caps the answer so one call fits the free-tier budget. A
      // cut-off list would read as a broken brief, so finish this turn from the rules,
      // which render the whole bucket and label themselves.
      if (this.publisherFunded && result && result.finishReason === "length") {
        throw new Error("answer truncated by the output cap");
      }
      this._ruleOnly = 0;
      const respMock = isMockResponse(this.mock, routeKind, result.model);
      this.trace?.end(span, {
        finishReason: result.finishReason,
        contentChars: result.content.length,
        toolCalls: result.toolCalls.map((t) => t.function.name),
        usage: result.usage,
        mock: respMock,
        verifiedReal: !respMock && !!result.model,
        respModel: result.model,
        routeKind,
      });
      return result;
    } catch (err) {
      if (turnTimer) clearTimeout(turnTimer);
      // A site-funded route that fails must not cost the visitor an answer: the page's own
      // rule-based brief needs no provider at all, so fall back to it and say so in the trace.
      if (this.publisherFunded) {
        if ((turnCtl && turnCtl.signal.aborted) || /timed out|abort|truncated/i.test(String(err && err.message || err))) this._ruleOnly = 1;
        const ruled = ruleBasedAnswer(messages, tools || []);
        if (ruled && ruled.toolCalls && ruled.toolCalls.length) {
          // Nothing has been read yet: hand back the rule-based tool call so the next turn
          // answers from the brief, never from the provider's error.
          this.trace?.update(span, { fallback: "rule-based plan", reason: String(err && err.message || err).slice(0, 200) });
          this.trace?.end(span, { finishReason: "tool_calls", toolCalls: ruled.toolCalls.map((t) => t.function.name), mock: false, verifiedReal: false, respModel: ruled.model, routeKind: "browser-rules", providerRefused: true });
          return ruled;
        }
        if (ruled && ruled.content) {
          this.trace?.update(span, { fallback: "rule-based answer", reason: String(err && err.message || err).slice(0, 200) });
          this.trace?.end(span, { finishReason: "stop", contentChars: ruled.content.length, mock: false, verifiedReal: false, respModel: ruled.model, routeKind: "browser-rules", providerRefused: true });
          if (onContentDelta) onContentDelta(ruled.content);
          return ruled;
        }
        if (err && err.siteBusy) {
          // The route is busy, so fall the whole turn to the same rules chain the model-off
          // path runs. That chain drives the front agent to the brief agent to the site's
          // brief action, which is the code that already answers this question without a
          // provider. The busy sentence below is only for when even that has nothing.
          try {
            const local = await localRouter.chat({ messages, tools: tools || [], onContentDelta, signal: turnSignal });
            const ruled = !localRouter.modelWasModel;
            this.trace?.end(span, {
              finishReason: local.finishReason,
              contentChars: local.content.length,
              toolCalls: local.toolCalls.map((t) => t.function.name),
              usage: local.usage,
              mock: false,
              verifiedReal: !ruled,
              respModel: local.model,
              routeKind: ruled ? "browser-rules" : "browser-local",
              providerRefused: true,
            });
            return local;
          } catch (localError) {
            this.trace?.update(span, { fallback: "rules chain failed", reason: String((localError && localError.message) || localError).slice(0, 200) });
          }
          // The rules had nothing for this question, so the visitor gets the route's own
          // sentence as an answer - never a thrown error, never an empty bubble.
          const note = String(err.message || "").trim();
          this.trace?.end(span, {
            finishReason: "stop",
            contentChars: note.length,
            mock: false,
            verifiedReal: false,
            respModel: "",
            routeKind: "site-busy",
          });
          this._ruleOnly = 1;
          if (onContentDelta) onContentDelta(note);
          return { content: note, toolCalls: [], finishReason: "stop", model: "", usage: null };
        }
      }
      const friendlyError = ProviderError.friendly(err, this.baseUrl);
      if (err?.name === "AbortError" && signal?.aborted) {
        this.trace?.end(span, { status: "steered", interrupted: true });
      } else {
        this.trace?.fail(span, friendlyError);
      }
      throw friendlyError;
    }
  }

  async _readSse(resp, onContentDelta, span, signal) {
    const reader = resp.body.getReader();
    const cancel = () => reader.cancel(signal?.reason).catch(() => {});
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) {
      await cancel();
      signal.throwIfAborted();
    }
    const dec = new TextDecoder();
    let buf = "";
    let content = "";
    const toolCalls = []; // one slot per call: its index when free, otherwise the next one
    // byIndex: each index (null for none) -> the slot its latest piece went to.
    // byId: each call id -> its slot.
    const slots = { byIndex: new Map(), byId: new Map() };
    let finishReason = null;
    let usage = null;
    let model = null;

    const handleChunk = (json) => {
      if (json.model) model = json.model;
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (!choice) return;
      const delta = choice.delta || {};
      if (delta.content) {
        content += delta.content;
        if (!signal?.aborted) {
          onContentDelta?.(delta.content);
          this.trace?.update(span, { streamChunk: delta.content });
        }
      }
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = LlmClient.toolCallSlot(toolCalls, tc, slots);
          if (!toolCalls[idx]) toolCalls[idx] = { id: tc.id, type: "function", function: { name: "", arguments: "" } };
          if (tc.id) toolCalls[idx].id = tc.id;
          if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
          if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
          // Gemini 3 puts a thought signature here. It rejects the next request unless
          // the signature comes back on the same call, so keep the field as received.
          if (tc.extra_content) toolCalls[idx].extra_content = tc.extra_content;
        }
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line || !line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (payload === "[DONE]") continue;
          try {
            handleChunk(JSON.parse(payload));
          } catch {
            /* ignore malformed keep-alive lines */
          }
        }
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
    }

    // A call with no arguments can arrive as ""; send it back as valid JSON.
    for (const t of toolCalls) if (t && !t.function.arguments.trim()) t.function.arguments = "{}";

    return { content, toolCalls: toolCalls.filter(Boolean), finishReason, usage, model };
  }

  /**
   * Return the slot in toolCalls that one streamed tool-call piece belongs to.
   *
   * A piece with the id of a call already started continues that call, even when pieces
   * of two calls interleave. Otherwise the piece goes to the current call at its index.
   * Most routers number each call and send its id on the first piece. Some routers
   * (LiteLLM, MLflow, older Ollama) number every call 0, so a new id starts a new call.
   * Gemini sends no index (or index null), sometimes with an empty id, so with no index a
   * second function name starts a new call too. A new call takes the slot its index names
   * when that slot is free, so calls keep the router's order even if they start out of order.
   *
   * :param toolCalls: The calls put together so far, one per slot.
   * :param piece: One entry of a chunk's delta.tool_calls.
   * :param slots: This stream's lookups, updated here. byIndex maps each index (null for
   *     pieces with no index) to the slot its latest piece went to, and byId maps each call
   *     id to its slot, so no lookup scans toolCalls.
   * :return: The slot number.
   */
  static toolCallSlot(toolCalls, piece, slots) {
    const index = Number.isInteger(piece.index) ? piece.index : null;
    let slot = piece.id ? slots.byId.get(piece.id) : undefined;
    if (slot === undefined) {
      slot = slots.byIndex.get(index);
      const call = slot === undefined ? undefined : toolCalls[slot];
      // A new id starts a new call. With no index, so does a second name: numbered pieces
      // may split a name, but a call with no index sends its name once.
      const secondName = index === null && piece.function?.name && call?.function?.name;
      if (!call || (piece.id && call.id) || secondName) {
        // A reused index, or no index, puts the new call at the end.
        slot = index !== null && !toolCalls[index] ? index : toolCalls.length;
      }
    }
    slots.byIndex.set(index, slot);
    // The caller gives the call this id, so later pieces with it find the call here.
    if (piece.id) slots.byId.set(piece.id, slot);
    return slot;
  }
}

// A canned question names one of the brief's four groups and asks nothing else. The page's
// own rules answer it exactly, so the provider is not called for it.
export function isCannedQuestion(messages) {
  const last = [...(messages || [])].reverse().find((m) => m && m.role === "user");
  const text = String((last && last.content) || "").trim();
  if (!text || text.length > 160) return false;
  if (/untouched|longest|summar|recommend|should|next shift|write|draft|explain why|compare/i.test(text)) return false;
  return /needs action|waiting on|at risk|changed this shift|what changed/i.test(text);
}
