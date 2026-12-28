// Stub out browser.* globals used by the extension scripts. Rebuilt before every
// test so call history and per-test overrides never leak between tests.
import { beforeEach, vi } from "vitest";

// Works like the real area, so state can outlive a reloaded background script.
function createSessionStorage() {
  const items = new Map();
  return {
    get: vi.fn(async (key = null) =>
      structuredClone(Object.fromEntries(key === null ? items : [...items].filter(([k]) => k === key)))
    ),
    set: vi.fn(async (values) => {
      for (const [k, v] of Object.entries(values)) items.set(k, structuredClone(v));
    }),
    remove: vi.fn(async (key) => void items.delete(key)),
  };
}

function createBrowser() {
  return {
    runtime: {
      sendMessage: vi.fn().mockResolvedValue(undefined),
      openOptionsPage: vi.fn(),
      onMessage: { addListener: vi.fn() },
    },
    storage: {
      session: createSessionStorage(),
      sync: {
        // Like the real API: unset keys resolve to the defaults passed in.
        get: vi.fn(async (defaults) => ({ ...defaults })),
        set: vi.fn().mockResolvedValue(undefined),
      },
    },
    action: {
      setBadgeText: vi.fn().mockResolvedValue(undefined),
      setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
    },
    tabs: {
      query: vi.fn().mockResolvedValue([{ id: 1 }]),
      reload: vi.fn(),
      onUpdated: { addListener: vi.fn() },
    },
    scripting: { executeScript: vi.fn().mockResolvedValue(undefined) },
  };
}

global.browser = createBrowser();
beforeEach(() => {
  global.browser = createBrowser();
});
