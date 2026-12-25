import { runImport } from "./importer.js";

// Message router — all cross-component communication goes through here
browser.runtime.onMessage.addListener((message, sender) => {
  // Content scripts carry their tabId via sender.tab; popup passes it explicitly
  const tabId = sender.tab?.id ?? message.tabId;

  switch (message.type) {
    case "GET_PAGE_STATE":
      return handleGetPageState(tabId);
    case "START_UPLOAD":
      return handleStartUpload(message.modelData, tabId);
    case "SCRAPE_RESULT":
      return handleScrapeResult(message.modelData, tabId, message.error, message.needsReload);
    case "RESCAN_TAB":
      return handleRescanTab(tabId);
    default:
      console.warn("[Manyfold] Unknown message type:", message.type);
  }
});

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
  return (await getTabState(tabId)) ?? { status: "idle" };
}

async function handleScrapeResult(modelData, tabId, error, needsReload = false) {
  if (!modelData) {
    if (needsReload) {
      const state = { status: "needs_reload" };
      await setTabState(tabId, state);
      notifyPopup(tabId, state);
      await browser.action.setBadgeText({ text: "↺", tabId });
      await browser.action.setBadgeBackgroundColor({ color: "#f59e0b", tabId });
    } else {
      const state = { status: "error", error: error ?? "Scraper returned no data." };
      await setTabState(tabId, state);
      notifyPopup(tabId, state);
      await browser.action.setBadgeText({ text: "!", tabId });
      await browser.action.setBadgeBackgroundColor({ color: "#ef4444", tabId });
    }
    return;
  }
  const state = { status: "ready", modelData };
  await setTabState(tabId, state);
  notifyPopup(tabId, state);
  await browser.action.setBadgeText({ text: "↑", tabId });
  await browser.action.setBadgeBackgroundColor({ color: "#22c55e", tabId });
}

async function handleRescanTab(tabId) {
  try {
    await browser.scripting.executeScript({
      target: { tabId },
      files: ["content-scripts/base-scraper.js", "content-scripts/makerworld.js"],
    });
  } catch (e) {
    setErrorState(tabId, `Could not scan page: ${e.message}`);
  }
}

async function handleStartUpload(modelData, tabId) {
  const settings = await getSettings();
  if (!settings.manyfoldUrl || !settings.oauthClientId || !settings.oauthClientSecret) {
    return { success: false, error: "Manyfold is not configured. Open extension options." };
  }

  await setTabState(tabId, { status: "uploading", progress: "Starting…", modelData });
  const state = await runImport({
    modelData,
    settings,
    onProgress: (progress) => notifyPopup(tabId, { status: "uploading", progress }),
  });

  await setTabState(tabId, state);
  notifyPopup(tabId, state);
  await setResultBadge(tabId, state);
  return toReply(state);
}

const RESULT_BADGES = {
  done: { text: "✓", color: "#22c55e" },
  partial: { text: "~", color: "#f59e0b" },
  error: { text: "!", color: "#ef4444" },
};

async function setResultBadge(tabId, state) {
  const badge = RESULT_BADGES[state.status];
  if (!badge) return;
  await browser.action.setBadgeText({ text: badge.text, tabId });
  await browser.action.setBadgeBackgroundColor({ color: badge.color, tabId });
}

function toReply(state) {
  if (state.status === "error") return { success: false, error: state.error };
  if (state.status === "duplicate") return state;
  return { success: true, ...state };
}

async function setErrorState(tabId, error) {
  const state = { status: "error", error };
  await setTabState(tabId, state);
  notifyPopup(tabId, state);
  browser.action.setBadgeText({ text: "!", tabId });
  browser.action.setBadgeBackgroundColor({ color: "#ef4444", tabId });
  return { success: false, error };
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
    await clearTabState(tabId);
    browser.action.setBadgeText({ text: "", tabId });

    if (/https:\/\/makerworld\.com\/.*\/models\/\d+/.test(changeInfo.url)) {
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
