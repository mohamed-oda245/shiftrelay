const status = document.querySelector('#assistant-status');
try {
  const { boot } = await import('./runtime/index.js');
  const booted = await boot('#agent-app', { originUrl: new URL('./', import.meta.url).href, sandboxWorkerUrl: new URL('runtime/sandbox-worker.js', import.meta.url).href });
  const engine = booted.engine;
  window.shiftRelayEngine = engine;
  // The site's model is on by default: the page demonstrates the published router and model.
  // The switch turns it off, and the page's own rules answer everything from then on.
  const siteModelBox = document.querySelector('#site-model');
  // engine.top is {manifest, base} until the network loads, and the llm is created with it.
  // Writing to engine.top.llm before that point silently did nothing, so a fresh load kept
  // rulesOnly true while the badge said the site's model was on. Load the network first.
  if (typeof engine.loadTop === 'function' && !(engine.top && engine.top.llm)) {
    try { await engine.loadTop(); } catch { /* the turn will retry and report */ }
  }
  const setSiteModel = (on) => {
    const llms = [engine.top && engine.top.llm, engine.llm, engine.router].filter((l) => l && typeof l === 'object');
    for (const llm of llms) llm.rulesOnly = !on;
    if (siteModelBox) siteModelBox.checked = !!on;
    document.dispatchEvent(new CustomEvent('shiftrelay:site-model', { detail: { on: !!on } }));
    if (status) {
      status.textContent = on
        ? "The site's model is on: it writes the answer, and the page's rules answer when it cannot."
        : "The page's own rules answer every question, with no model involved.";
    }
  };
  if (siteModelBox) siteModelBox.addEventListener('change', () => setSiteModel(siteModelBox.checked));
  // On by default: the published router and model are what the entry demonstrates. The
  // switch turns it off, and the rules answer everything from then on.
  setSiteModel(true);
  if (!engine.publisherFundedLLM && status) {
    status.textContent = engine.localModel
      ? 'It runs a model in this browser, with no key: open AI model settings to start it, or to use your own provider key instead.'
      : 'Add your own model key in settings to chat.';
  }
} catch (error) {
  status.textContent = 'Assistant could not load. The deterministic demo page still works.';
  console.error(error);
}
