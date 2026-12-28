// Chrome only. Imports run in an offscreen page because Chrome stops the service
// worker when a fetch takes over 30 seconds or an event takes over 5 minutes.
const PAGE = "offscreen/offscreen.html";

export function usesOffscreen() {
  return Boolean(browser.offscreen);
}

export async function pageExists() {
  const contexts = await browser.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [browser.runtime.getURL(PAGE)],
  });
  return contexts.length > 0;
}

/** Resolves to true if the page had to be created. */
export async function ensurePage() {
  if (await pageExists()) return false;
  await browser.offscreen.createDocument({
    url: PAGE,
    reasons: ["BLOBS"],
    justification: "Downloads model files and uploads them to Manyfold.",
  });
  return true;
}

export async function closePage() {
  if (await pageExists()) await browser.offscreen.closeDocument();
}

export async function sendJob(job) {
  const reply = await browser.runtime.sendMessage({ target: "offscreen", type: "RUN_IMPORT", ...job });
  if (!reply?.received) throw new Error("The import page did not respond.");
}
