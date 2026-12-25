// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MANYFOLD, model, installNetwork } from "./import-fixtures.js";

const job = {
  target: "offscreen",
  type: "RUN_IMPORT",
  importId: "a",
  tabId: 1,
  modelData: model(),
  settings: { manyfoldUrl: MANYFOLD, oauthClientId: "id", oauthClientSecret: "secret" },
};

let listener;
const sent = (type) => browser.runtime.sendMessage.mock.calls.map(([m]) => m).filter((m) => m.type === type);

beforeEach(async () => {
  installNetwork();
  vi.resetModules();
  await import("../offscreen/offscreen.js");
  listener = browser.runtime.onMessage.addListener.mock.lastCall[0];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("offscreen page", () => {
  it("ignores messages meant for others", () => {
    expect(listener({ type: "GET_PAGE_STATE", tabId: 1 })).toBeUndefined();
    expect(listener({ type: "STATE_UPDATE", tabId: 1, state: {} })).toBeUndefined();
    expect(sent("IMPORT_PROGRESS")).toEqual([]);
  });

  it("acknowledges a job at once, then reports progress and the result", async () => {
    expect(await listener(job)).toEqual({ received: true });
    await vi.waitFor(() =>
      expect(sent("IMPORT_FINISHED")).toEqual([
        { type: "IMPORT_FINISHED", importId: "a", tabId: 1, state: { status: "done", modelUrl: `${MANYFOLD}/models` } },
      ])
    );
    expect(sent("IMPORT_PROGRESS")[0]).toEqual({
      type: "IMPORT_PROGRESS",
      importId: "a",
      tabId: 1,
      progress: "Authenticating…",
    });
  });

  it("finishes the import when a progress message cannot be delivered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    browser.runtime.sendMessage.mockRejectedValueOnce(new Error("no receiver"));
    await listener(job);
    await vi.waitFor(() => expect(sent("IMPORT_FINISHED")).toHaveLength(1));
    expect(JSON.stringify(console.warn.mock.calls)).not.toContain("secret");
  });

  it("retries the result until it is delivered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const realSetTimeout = setTimeout;
    vi.stubGlobal("setTimeout", (fn) => realSetTimeout(fn, 0));
    let failures = 2;
    browser.runtime.sendMessage.mockImplementation(async ({ type }) => {
      if (type === "IMPORT_FINISHED" && failures-- > 0) throw new Error("no receiver");
    });
    await listener(job);
    await vi.waitFor(() => expect(sent("IMPORT_FINISHED")).toHaveLength(3));
    await new Promise((r) => realSetTimeout(r, 20));
    expect(sent("IMPORT_FINISHED")).toHaveLength(3);
  });
});
