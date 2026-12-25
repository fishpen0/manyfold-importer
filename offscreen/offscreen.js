import { runImport } from "../background/importer.js";

// Chrome stops the service worker during long uploads, so imports run here.
// Only browser.runtime is available in offscreen pages.

// Not async: an async listener would answer messages meant for the worker.
browser.runtime.onMessage.addListener((message) => {
  if (message.target !== "offscreen" || message.type !== "RUN_IMPORT") return;
  run(message);
  return Promise.resolve({ received: true });
});

async function run({ importId, tabId, modelData, settings }) {
  const state = await runImport({
    modelData,
    settings,
    onProgress: (progress) => report({ type: "IMPORT_PROGRESS", importId, tabId, progress }),
  });
  report({ type: "IMPORT_FINISHED", importId, tabId, state });
}

function report(message) {
  browser.runtime.sendMessage(message).catch((e) => {
    console.warn(`[Manyfold] Could not deliver ${message.type}:`, e.message);
  });
}
