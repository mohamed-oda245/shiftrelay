// local-model-worker.js — downloads the in-browser model once and runs it here.
// Added for the Open Agentic Web entry. See local-router.js and README.md.
//
// The page starts this module worker only after the visitor agrees, because the first
// load downloads the model's weights (hundreds of megabytes) from the Hugging Face
// hub. The browser caches them, so later visits load from the cache.
//
// transformers.js runs the ONNX weights with WebGPU when the browser has an adapter,
// and on the CPU otherwise.

// transformers.js 4.3.2, bundled into this site so the page needs no third-party script at
// load time. Its ONNX runtime loads its own wasm build from a CDN on first use.
import { pipeline, env } from "./transformers.bundle.js";

// The weights come from the hub; nothing is read from this origin.
env.allowLocalModels = false;

let generator = null;
let device = "wasm";

self.addEventListener("message", (event) => {
  const message = event.data || {};
  if (message.type === "load") loadModel(message);
  else if (message.type === "generate") generate(message);
});

/** Load the model, reporting the download as it goes. */
async function loadModel(message) {
  try {
    device = message.device === "webgpu" ? "webgpu" : "wasm";
    const files = new Map();
    generator = await pipeline("text-generation", message.model, {
      device,
      dtype: message.dtype,
      progress_callback: (report) => {
        if (!report || report.status !== "progress" || !report.file) return;
        files.set(report.file, { loaded: report.loaded || 0, total: report.total || 0 });
        let loaded = 0;
        let total = 0;
        for (const entry of files.values()) {
          loaded += entry.loaded;
          total += entry.total;
        }
        self.postMessage({
          type: "progress",
          progress: total ? loaded / total : 0,
          detail: `Downloading the in-browser model: ${total ? Math.round((loaded / total) * 100) : 0}%`,
        });
      },
    });
    self.postMessage({ type: "ready", device });
  } catch (error) {
    self.postMessage({ type: "error", message: (error && error.message) || String(error) });
  }
}

/** Write one reply for the chat the page sent. */
async function generate(message) {
  try {
    if (!generator) throw new Error("The model is not loaded yet.");
    const prompt = await applyTemplate(message.messages || []);
    const output = await generator(prompt, {
      max_new_tokens: message.maxNewTokens || 256,
      do_sample: false,
      repetition_penalty: 1.05,
      return_full_text: false,
    });
    let text = Array.isArray(output)
      ? String((output[0] && output[0].generated_text) || "")
      : String(output || "");
    // Some versions return the prompt with the answer; keep only the answer.
    if (text.startsWith(prompt)) text = text.slice(prompt.length);
    self.postMessage({ type: "result", id: message.id, text });
  } catch (error) {
    self.postMessage({ type: "error", id: message.id, message: (error && error.message) || String(error) });
  }
}

/** Render the chat with the model's own template, or ChatML when it has none. */
async function applyTemplate(messages) {
  const tokenizer = generator && generator.tokenizer;
  if (tokenizer && typeof tokenizer.apply_chat_template === "function") {
    try {
      const text = await tokenizer.apply_chat_template(messages, { tokenize: false, add_generation_prompt: true });
      if (typeof text === "string" && text.trim()) return text;
    } catch {
      /* fall through to ChatML */
    }
  }
  return messages.map((m) => `<|im_start|>${m.role}\n${m.content}<|im_end|>\n`).join("")
    + "<|im_start|>assistant\n";
}
