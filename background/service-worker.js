import { runImport } from "./importer.js";
import { designIdOf, findImport, getImport, listImports, removeImport, saveImport } from "./active-imports.js";
import { closePage, ensurePage, pageExists, sendJob, usesOffscreen } from "./offscreen-page.js";

const INTERRUPTED = "Import was interrupted. Check Manyfold before retrying.";

// Message router — all cross-component communication goes through here
browser.runtime.onMessage.addListener((message, sender) => {
  // Content scripts carry their tabId via sender.tab; popup passes it explicitly
  const tabId = sender.tab?.id ?? message.tabId;

  switch (message.type) {
    case "GET_PAGE_STATE":
      return serialize(() => handleGetPageState(tabId));
    case "START_UPLOAD":
      return handleStartUpload(message.modelData, tabId);
    case "SCRAPE_RESULT":
      return serialize(() => handleScrapeResult(message, tabId, sender.tab?.url));
    case "RESCAN_TAB":
      return handleRescanTab(tabId);
    case "IMPORT_PROGRESS":
      if (sender.tab) return; // Only the offscreen page reports on imports
      return serialize(() => recordProgress(message.importId, message.progress));
    case "IMPORT_FINISHED":
      if (sender.tab) return;
      return serialize(() => finishImport(message.importId, message.state));
    default:
      console.warn("[Manyfold] Unknown message type:", message.type);
  }
});

// Everything that changes tab or import state runs here, one at a time, so a slow
// write can't land after a later one. Never hold it for the length of an import.
let queue = Promise.resolve();
function serialize(fn) {
  const result = queue.then(fn);
  queue = result.catch(() => {});
  return result;
}

// In-memory cache for the current service worker lifetime.
// Backed by storage.session so state survives worker restarts (Firefox 115+, Chrome 102+).
const tabState = new Map();

async function getTabState(tabId) {
  if (tabState.has(tabId)) return tabState.get(tabId);
  const key = `tabState_${tabId}`;
  const result = await browser.storage.session.get(key);
  if (result[key]) {
    tabState.set(tabId, result[key]);
    return result[key];
  }
  return null;
}

async function setTabState(tabId, state) {
  tabState.set(tabId, state);
  await browser.storage.session.set({ [`tabState_${tabId}`]: state });
}

async function clearTabState(tabId) {
  tabState.delete(tabId);
  await browser.storage.session.remove(`tabState_${tabId}`);
}

async function handleGetPageState(tabId) {
  const state = await getTabState(tabId);
  if (state?.status === "uploading") {
    const record = await getImport(state.importId);
    if (!record || !(await isRunning(record))) {
      if (record) await removeImport(record.importId);
      await setErrorState(tabId, INTERRUPTED);
      return getTabState(tabId);
    }
  }
  return state ?? { status: "idle" };
}

async function handleScrapeResult({ modelData, error, needsReload }, tabId, pageUrl) {
  const record = await findImport(tabId, designIdOf(modelData?.sourceUrl ?? pageUrl));
  if (record) {
    if (await isRunning(record)) return showImport(record);
    await removeImport(record.importId);
    return setErrorState(tabId, INTERRUPTED);
  }

  if (modelData) {
    await showState(tabId, { status: "ready", modelData });
    await setBadge(tabId, "↑", "#22c55e");
  } else if (needsReload) {
    await showState(tabId, { status: "needs_reload" });
    await setBadge(tabId, "↺", "#f59e0b");
  } else {
    await setErrorState(tabId, error ?? "Scraper returned no data.");
  }
}

async function handleRescanTab(tabId) {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["content-scripts/base-scraper.js", "content-scripts/makerworld.js"],
    });
  } catch (e) {
    await serialize(() => setErrorState(tabId, `Could not scan page: ${e.message}`));
  }
}

// Firefox only: imports running in this background script. Empty after a restart,
// which is how a record left in storage is recognised as interrupted.
const running = new Set();

async function isRunning({ importId, interrupted }) {
  if (interrupted) return false;
  return usesOffscreen() ? pageExists() : running.has(importId);
}

// If the tab has moved on, keep the record so the user hears about it on return.
async function markInterrupted(record) {
  const { importId, tabId } = record;
  if ((await getTabState(tabId))?.importId === importId) {
    await removeImport(importId);
    await setErrorState(tabId, INTERRUPTED);
  } else {
    await saveImport({ ...record, interrupted: true });
  }
}

async function handleStartUpload(modelData, tabId) {
  const settings = await getSettings();
  if (!settings.manyfoldUrl || !settings.oauthClientId || !settings.oauthClientSecret) {
    return { success: false, error: "Manyfold is not configured. Open extension options." };
  }

  const { importId, error } = await serialize(() => beginImport(modelData, settings, tabId));
  if (error) return { success: false, error };
  if (usesOffscreen()) return { accepted: true };

  const state = await runImport({
    modelData,
    settings,
    onProgress: (progress) => {
      serialize(() => recordProgress(importId, progress)).catch((e) =>
        console.warn("[Manyfold] Could not save progress:", e.message)
      );
    },
  });
  await serialize(() => finishImport(importId, state));
  return toReply(state);
}

async function beginImport(modelData, settings, tabId) {
  if (usesOffscreen()) {
    try {
      // A new page means any recorded import died with the previous one
      if (await ensurePage()) {
        for (const record of await listImports()) await markInterrupted(record);
      }
    } catch (e) {
      return { error: `Could not start the import: ${e.message}` };
    }
  }

  const designId = designIdOf(modelData.sourceUrl);
  const existing = await findImport(tabId, designId);
  if (existing) {
    if (await isRunning(existing)) return { error: "This model is already being imported." };
    await removeImport(existing.importId);
  }

  const record = { importId: crypto.randomUUID(), tabId, designId, modelData, progress: "Starting…" };
  await saveImport(record);
  await showState(tabId, uploadingState(record));

  if (!usesOffscreen()) {
    running.add(record.importId);
    return { importId: record.importId };
  }
  try {
    await sendJob({ importId: record.importId, tabId, modelData, settings });
    return { importId: record.importId };
  } catch (e) {
    const error = `Could not start the import: ${e.message}`;
    await finishImport(record.importId, { status: "error", error });
    return { error };
  }
}

async function recordProgress(importId, progress) {
  const record = await getImport(importId);
  if (!record) return;
  const updated = { ...record, progress };
  await saveImport(updated);
  // The tab may have moved on to another page or import since
  if ((await getTabState(record.tabId))?.importId === importId) {
    await showState(record.tabId, uploadingState(updated));
  }
}

async function finishImport(importId, state) {
  running.delete(importId);
  const record = await getImport(importId);
  if (record) {
    await removeImport(importId);
    await showResult(record, state);
  }
  if (usesOffscreen() && (await listImports()).every((r) => r.interrupted)) await closePage();
}

async function showResult({ importId, tabId, modelData }, state) {
  const current = await getTabState(tabId);
  if (current?.status === "uploading" && current.importId !== importId) {
    console.log("[Manyfold] Import finished in the background:", modelData.title, state.status);
    return;
  }
  await showState(tabId, state);
  const badge = RESULT_BADGES[state.status];
  if (badge) await setBadge(tabId, badge.text, badge.color);
}

const RESULT_BADGES = {
  done: { text: "✓", color: "#22c55e" },
  partial: { text: "~", color: "#f59e0b" },
  error: { text: "!", color: "#ef4444" },
};

function uploadingState({ importId, progress, modelData }) {
  return { status: "uploading", importId, progress, modelData };
}

async function showImport(record) {
  await showState(record.tabId, uploadingState(record));
  await setBadge(record.tabId, "↑", "#22c55e");
}

async function showState(tabId, state) {
  await setTabState(tabId, state);
  notifyPopup(tabId, state);
}

async function setBadge(tabId, text, color) {
  try {
    await browser.action.setBadgeText({ text, tabId });
    if (color) await browser.action.setBadgeBackgroundColor({ color, tabId });
  } catch (e) {
    console.warn("[Manyfold] Could not set badge:", e.message); // The tab may be closed
  }
}

function toReply(state) {
  if (state.status === "error") return { success: false, error: state.error };
  if (state.status === "duplicate") return state;
  return { success: true, ...state };
}

async function setErrorState(tabId, error) {
  await showState(tabId, { status: "error", error });
  await setBadge(tabId, "!", "#ef4444");
}

function notifyPopup(tabId, state) {
  browser.runtime.sendMessage({ type: "STATE_UPDATE", tabId, state }).catch(() => {
    // Popup may not be open — ignore
  });
}

async function getSettings() {
  return browser.storage.sync.get({
    manyfoldUrl: "",
    oauthClientId: "",
    oauthClientSecret: "",
    defaultCollectionId: "",
    profileSelection: "first",
    multiModelMode: "single",
    singleProfileCollection: "model",
  });
}

// Track pending SPA-navigation checks: tabId → timer id
const pendingSpaCheck = new Map();

// Clear badge when navigating away; re-inject on SPA navigation to model pages.
// SPA navigation fires changeInfo.url but NOT changeInfo.status: "loading" (no page reload).
// We schedule a re-injection after 500ms and cancel it if a real page load starts first.
browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    const stillImporting = await serialize(async () => {
      const record = await findImport(tabId, designIdOf(changeInfo.url));
      if (record && (await isRunning(record))) {
        await showImport(record);
        return true;
      }
      await clearTabState(tabId);
      await setBadge(tabId, "");
      return false;
    });

    if (stillImporting) {
      clearTimeout(pendingSpaCheck.get(tabId));
      pendingSpaCheck.delete(tabId);
    } else if (designIdOf(changeInfo.url)) {
      const existing = pendingSpaCheck.get(tabId);
      if (existing) clearTimeout(existing);

      const timer = setTimeout(async () => {
        pendingSpaCheck.delete(tabId);
        if (tabState.has(tabId)) return; // Manifest injection already ran
        try {
          await browser.scripting.executeScript({
            target: { tabId },
            files: ["content-scripts/base-scraper.js", "content-scripts/makerworld.js"],
          });
        } catch (e) {
          console.warn("[Manyfold] SPA re-injection failed:", e.message);
        }
      }, 500);
      pendingSpaCheck.set(tabId, timer);
    }
  }

  if (changeInfo.status === "loading") {
    // Real page load — content scripts will be injected by the manifest; cancel SPA check
    const timer = pendingSpaCheck.get(tabId);
    if (timer) {
      clearTimeout(timer);
      pendingSpaCheck.delete(tabId);
    }
  }
});
