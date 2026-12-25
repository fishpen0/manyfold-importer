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
  // The worker counts the import as running until it hears this, so keep trying
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await report({ type: "IMPORT_FINISHED", importId, tabId, state })) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function report(message) {
  try {
    await browser.runtime.sendMessage(message);
    return true;
  } catch (e) {
    console.warn(`[Manyfold] Could not deliver ${message.type}:`, e.message);
    return false;
  }
}
