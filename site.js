const status = document.querySelector('#assistant-status');
try {
  const { boot } = await import('./runtime/index.js');
  const booted = await boot('#agent-app', { originUrl: new URL('./', import.meta.url).href, sandboxWorkerUrl: new URL('runtime/sandbox-worker.js', import.meta.url).href });
  const engine = booted.engine;
  window.shiftRelayEngine = engine;
  status.textContent = engine.publisherFundedLLM
    ? "Assistant ready. The badge above the chat says what answered: the page's rules first, and the site's model only once it has written the prose. Add your own key in settings to use your provider instead."
    : engine.localModel
      ? 'Assistant ready. It runs a model in this browser, with no key: open AI model settings to start it, or to use your own provider key instead.'
      : 'Assistant ready. Add your own model key in settings to chat.';
} catch (error) {
  status.textContent = 'Assistant could not load. The deterministic demo page still works.';
  console.error(error);
}
