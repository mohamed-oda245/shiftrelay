const status = document.querySelector('#assistant-status');
try {
  const { boot } = await import('./runtime/index.js');
  const booted = await boot('#agent-app', { originUrl: new URL('./', import.meta.url).href, sandboxWorkerUrl: new URL('runtime/sandbox-worker.js', import.meta.url).href });
  const engine = booted.engine;
  window.shiftRelayEngine = engine;
  // The site's model is off by default: the page's own rules answer every question and
  // nothing reaches the model route until the visitor switches it on.
  const siteModelBox = document.querySelector('#site-model');
  const setSiteModel = (on) => {
    if (engine.top && engine.top.llm) engine.top.llm.rulesOnly = !on;
    if (siteModelBox) siteModelBox.checked = !!on;
    document.dispatchEvent(new CustomEvent('shiftrelay:site-model', { detail: { on: !!on } }));
    status.textContent = on
      ? "Assistant ready. The site's model is on: it writes the answer, and the page's rules answer when it cannot. Switch it off to have the rules answer everything."
      : "Assistant ready. The page's own rules answer every question, with no model involved. Switch on the site's model above the chat for free-form answers written by it.";
  };
  if (siteModelBox) siteModelBox.addEventListener('change', () => setSiteModel(siteModelBox.checked));
  setSiteModel(false);
  if (!engine.publisherFundedLLM) {
    status.textContent = engine.localModel
      ? 'Assistant ready. It runs a model in this browser, with no key: open AI model settings to start it, or to use your own provider key instead.'
      : 'Assistant ready. Add your own model key in settings to chat.';
  }
} catch (error) {
  status.textContent = 'Assistant could not load. The deterministic demo page still works.';
  console.error(error);
}
