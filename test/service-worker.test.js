// @vitest-environment node
//
// Drives the background script through its real entry points (runtime messages
// and tab events), faking only browser.* and the network.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MANYFOLD, INSTANCE_API, file, model, json, status, installNetwork } from "./import-fixtures.js";

const TAB = 1;
const SCRIPTS = ["content-scripts/base-scraper.js", "content-scripts/makerworld.js"];

let routes, requests, settings;

async function loadWorker() {
  vi.resetModules();
  await import("../background/service-worker.js");
}
const send = (message, sender = {}) => browser.runtime.onMessage.addListener.mock.lastCall[0](message, sender);
const tabUpdated = (changeInfo) => browser.tabs.onUpdated.addListener.mock.lastCall[0](TAB, changeInfo, {});
const upload = (modelData = model()) => send({ type: "START_UPLOAD", modelData, tabId: TAB });
const pageState = () => send({ type: "GET_PAGE_STATE", tabId: TAB });

const badge = () => browser.action.setBadgeText.mock.lastCall?.[0].text;
const requested = (key) => requests.filter((r) => r.key === key);
const importedModels = () => requested(`POST ${MANYFOLD}/models`).map((r) => JSON.parse(r.body));

beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});

  settings = { manyfoldUrl: MANYFOLD, oauthClientId: "id", oauthClientSecret: "secret" };
  browser.storage.sync.get.mockImplementation(async (defaults) => ({ ...defaults, ...settings }));

  ({ routes, requests } = installNetwork());

  await loadWorker();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("page state", () => {
  it("is idle for an unknown tab", async () => {
    expect(await pageState()).toEqual({ status: "idle" });
  });

  it("ignores unknown messages", () => {
    expect(send({ type: "NOPE" })).toBeUndefined();
  });

  it("stores a scrape result under the sending tab", async () => {
    await send({ type: "SCRAPE_RESULT", modelData: model() }, { tab: { id: TAB } });
    expect(await pageState()).toEqual({ status: "ready", modelData: model() });
    expect(badge()).toBe("↑");
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({
      type: "STATE_UPDATE",
      tabId: TAB,
      state: { status: "ready", modelData: model() },
    });
  });

  it.each([
    [{ needsReload: true }, { status: "needs_reload" }, "↺"],
    [{ error: "Log in" }, { status: "error", error: "Log in" }, "!"],
    [{}, { status: "error", error: "Scraper returned no data." }, "!"],
  ])("handles an empty scrape result %o", async (extra, state, text) => {
    await send({ type: "SCRAPE_RESULT", modelData: null, ...extra }, { tab: { id: TAB } });
    expect(await pageState()).toEqual(state);
    expect(badge()).toBe(text);
  });

  it("restores state from session storage after a worker restart", async () => {
    browser.storage.session.get.mockResolvedValue({ [`tabState_${TAB}`]: { status: "done" } });
    expect(await pageState()).toEqual({ status: "done" });
    await pageState();
    expect(browser.storage.session.get).toHaveBeenCalledOnce();
  });

  it("survives the popup being closed", async () => {
    browser.runtime.sendMessage.mockRejectedValue(new Error("no receiver"));
    await send({ type: "SCRAPE_RESULT", modelData: model() }, { tab: { id: TAB } });
    expect((await pageState()).status).toBe("ready");
  });
});

describe("RESCAN_TAB", () => {
  it("re-injects the scraper", async () => {
    await send({ type: "RESCAN_TAB", tabId: TAB });
    expect(browser.scripting.executeScript).toHaveBeenCalledWith({ target: { tabId: TAB }, files: SCRIPTS });
  });

  it("reports pages it cannot scan", async () => {
    browser.scripting.executeScript.mockRejectedValue(new Error("restricted"));
    await send({ type: "RESCAN_TAB", tabId: TAB });
    expect(await pageState()).toEqual({ status: "error", error: "Could not scan page: restricted" });
  });
});

describe("START_UPLOAD: single model", () => {
  it.each(["manyfoldUrl", "oauthClientId", "oauthClientSecret"])("requires %s", async (key) => {
    settings[key] = "";
    expect(await upload()).toEqual({ success: false, error: expect.stringMatching(/not configured/) });
    expect(requests).toEqual([]);
  });

  it("imports the files and cover as one model", async () => {
    settings.defaultCollectionId = "/collections/default";
    const result = await upload(
      model({ files: [file(10), file(11)], coverImageUrl: "https://cdn.example.com/cover.jpg" })
    );

    expect(result).toEqual({ success: true, status: "done", modelUrl: `${MANYFOLD}/models` });
    const [payload, ...rest] = importedModels();
    expect(rest).toEqual([]);
    expect(payload).toMatchObject({
      name: "Benchy",
      keywords: ["boat"],
      "spdx:license": { licenseId: "CC-BY-4.0" },
      isPartOf: [{ "@id": "/collections/default" }],
    });
    expect(payload.files.map((f) => f.name)).toEqual(["ten.3mf", "eleven.3mf", "cover.jpg"]);
    expect(badge()).toBe("✓");
    expect((await pageState()).status).toBe("done");
  });

  it("stops when authentication fails", async () => {
    routes[`POST ${MANYFOLD}/oauth/token`] = status(401);
    const result = await upload();
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Authentication failed.*401/) });
    expect(await pageState()).toEqual({ status: "error", error: result.error });
    expect(requests).toHaveLength(1);
  });

  it.each([
    ["3mf", "f3mf", "stl"],
    ["stl", "stl", "f3mf"],
  ])("tries the other format when %s is not available", async (fileExt, first, second) => {
    routes[`GET ${INSTANCE_API}/10/${first}`] = status(404);
    routes[`GET ${INSTANCE_API}/10/${second}`] = () => json({ url: "https://cdn.example.com/10" });
    expect((await upload(model({ files: [file(10, { fileExt })] }))).success).toBe(true);
    // No name in the response, so the profile name is kept
    expect(importedModels()[0].files[0].name).toBe("Profile 10");
  });

  it("uses a known download URL without asking MakerWorld", async () => {
    await upload(model({ files: [file(10, { downloadUrl: "https://cdn.example.com/10" })] }));
    expect(requested(`GET ${INSTANCE_API}/10/f3mf`)).toEqual([]);
    expect(importedModels()).toHaveLength(1);
  });

  it.each([
    ["rate limiting", status(429), /rate-limited/],
    ["a CAPTCHA", status(418), /CAPTCHA/],
    ["a rejected session", status(403), /HTTP 403.*logged in/],
    ["a network failure", () => { throw new Error("offline"); }, /Network error.*offline/],
  ])("explains %s from MakerWorld", async (_, response, message) => {
    routes[`GET ${INSTANCE_API}/10/f3mf`] = response;
    expect(await upload()).toEqual({ success: false, error: expect.stringMatching(message) });
    expect(importedModels()).toEqual([]);
  });

  it("fails when neither format has a download", async () => {
    routes[`GET ${INSTANCE_API}/10/f3mf`] = () => json({});
    routes[`GET ${INSTANCE_API}/10/stl`] = status(404);
    expect((await upload()).error).toMatch(/No downloadable file found for "Profile 10"/);
  });

  it("imports the files that did download", async () => {
    routes["GET https://cdn.example.com/10"] = status(500);
    expect((await upload(model({ files: [file(10), file(11)] }))).success).toBe(true);
    expect(importedModels()[0].files.map((f) => f.name)).toEqual(["eleven.3mf"]);
  });

  it("fails when nothing could be downloaded", async () => {
    routes["GET https://cdn.example.com/10"] = status(500);
    expect((await upload()).error).toBe("No files could be downloaded.");
  });

  it("imports without the cover when it cannot be downloaded", async () => {
    routes["GET https://cdn.example.com/cover.jpg"] = status(404);
    expect((await upload(model({ coverImageUrl: "https://cdn.example.com/cover.jpg" }))).success).toBe(true);
    expect(importedModels()[0].files.map((f) => f.name)).toEqual(["ten.3mf"]);
  });

  it("reports a failed import", async () => {
    routes[`POST ${MANYFOLD}/models`] = status(422);
    expect((await upload()).error).toMatch(/Import failed.*422/);
    expect(badge()).toBe("!");
  });

  describe("when a model with the same title exists", () => {
    beforeEach(() => {
      routes[`GET ${MANYFOLD}/models`] = () =>
        json({ member: [{ "@id": "http://localhost:3214/models/abc", name: "Benchy" }] });
    });

    it("stops and links to it", async () => {
      expect(await upload()).toMatchObject({ status: "duplicate", existingUrl: `${MANYFOLD}/models/abc` });
      expect(importedModels()).toEqual([]);

      const saved = browser.storage.session.set.mock.lastCall[0][`tabState_${TAB}`];
      expect(saved).not.toHaveProperty("downloadedFiles");
    });

    it("imports anyway when told to skip the check", async () => {
      expect((await upload(model({ _skipDuplicateCheck: true }))).success).toBe(true);
      expect(importedModels()).toHaveLength(1);
    });
  });
});

describe("START_UPLOAD: collection", () => {
  let delays;

  beforeEach(() => {
    settings.multiModelMode = "collection";
    settings.defaultCollectionId = "/collections/parent";
    // Skip the real pause between profiles, but record that it was requested
    delays = [];
    const realSetTimeout = setTimeout;
    vi.stubGlobal("setTimeout", (fn, ms) => {
      delays.push(ms);
      return realSetTimeout(fn, 0);
    });
  });

  const twoProfiles = () => model({ files: [file(10), file(11)] });

  it("creates a collection and imports each profile as its own model", async () => {
    const result = await upload(
      model({
        files: [
          file(10, {
            instanceDescription: "Fine",
            contributor: { name: "Bob" },
            instanceCoverUrl: "https://cdn.example.com/cover.jpg",
          }),
          file(11),
        ],
      })
    );

    expect(result).toEqual({ success: true, status: "done", modelUrl: `${MANYFOLD}/collections/new` });
    expect(JSON.parse(requested(`POST ${MANYFOLD}/collections`)[0].body)).toEqual({
      name: "Benchy",
      caption: "by Ada",
      description: "A boat\n\nSource: https://makerworld.com/en/models/123",
      isPartOf: { "@id": "/collections/parent" },
    });

    const [first, second] = importedModels();
    expect(first).toMatchObject({
      name: "Profile 10",
      description: "Fine\n\nProfile by Bob\n\nSource: https://makerworld.com/en/models/123",
      isPartOf: [{ "@id": "http://localhost:3214/collections/new" }],
    });
    expect(first.files.map((f) => f.name)).toEqual(["ten.3mf", "cover.jpg"]);
    expect(second.name).toBe("Profile 11");
    expect(delays).toEqual([1000]); // between profiles only
    expect(badge()).toBe("✓");
  });

  it("reuses a collection with the same name", async () => {
    routes[`GET ${MANYFOLD}/collections`] = () => json({ member: [{ "@id": "/collections/old", name: "Benchy" }] });
    expect((await upload(twoProfiles())).modelUrl).toBe(`${MANYFOLD}/collections/old`);
    expect(requested(`POST ${MANYFOLD}/collections`)).toEqual([]);
  });

  it("creates a bare collection when creator, source and parent are unknown", async () => {
    settings.defaultCollectionId = "";
    await upload(model({ files: [file(10), file(11)], creator: null, sourceUrl: null, description: "" }));
    expect(JSON.parse(requested(`POST ${MANYFOLD}/collections`)[0].body)).toEqual({ name: "Benchy" });
  });

  it("stops when the collection cannot be created", async () => {
    routes[`POST ${MANYFOLD}/collections`] = status(403);
    expect((await upload(twoProfiles())).error).toMatch(/Could not create collection.*403/);
    expect(importedModels()).toEqual([]);
  });

  it("reports a partial import when some profiles fail", async () => {
    routes[`GET ${INSTANCE_API}/10/f3mf`] = status(500);
    expect(await upload(twoProfiles())).toEqual({
      success: true,
      status: "partial",
      imported: 1,
      total: 2,
      failed: 1,
      collectionUrl: `${MANYFOLD}/collections/new`,
    });
    expect(badge()).toBe("~");
  });

  it("aborts on rate limiting instead of hitting the remaining profiles", async () => {
    routes[`GET ${INSTANCE_API}/10/f3mf`] = status(429);
    expect((await upload(twoProfiles())).error).toMatch(/rate-limited/);
    expect(requested(`GET ${INSTANCE_API}/11/f3mf`)).toEqual([]);
  });

  it("fails when every profile fails", async () => {
    routes[`POST ${MANYFOLD}/models`] = status(500);
    expect((await upload(twoProfiles())).error).toMatch(/No profiles could be imported/);
  });

  it("imports a profile without its cover when that cannot be downloaded", async () => {
    routes["GET https://cdn.example.com/cover.jpg"] = status(404);
    const covered = file(10, { instanceCoverUrl: "https://cdn.example.com/cover.jpg" });
    expect((await upload(model({ files: [covered, file(11)] }))).status).toBe("done");
    expect(importedModels()[0].files.map((f) => f.name)).toEqual(["ten.3mf"]);
  });
});

describe("while an import is running", () => {
  const INTERRUPTED = "Import was interrupted. Check Manyfold before retrying.";
  const PAGE = "https://makerworld.com/en/models/123-benchy";
  const OTHER_PAGE = "https://makerworld.com/en/models/456-other";
  const other = () =>
    model({ title: "Other", sourceUrl: "https://makerworld.com/en/models/456", files: [file(11)] });

  let gates;

  beforeEach(() => {
    gates = [];
    routes[`PATCH ${MANYFOLD}/upload/1`] = async () => {
      await gates.shift();
      return new Response(null, { status: 204 });
    };
  });

  /** Hold the next file upload until the returned function is called. */
  function blockUpload() {
    let release;
    gates.push(new Promise((r) => (release = r)));
    return release;
  }

  const scrape = (modelData, extra = {}, url = PAGE) =>
    send({ type: "SCRAPE_RESULT", modelData, ...extra }, { tab: { id: TAB, url } });
  const uploadsStarted = (n) =>
    vi.waitFor(() => expect(requested(`PATCH ${MANYFOLD}/upload/1`)).toHaveLength(n));
  const importKeys = async () =>
    Object.keys(await browser.storage.session.get(null)).filter((key) => key.startsWith("import_"));

  /** Start an import and wait until its file upload is being held. */
  async function startBlocked(modelData = model()) {
    const release = blockUpload();
    const before = requested(`PATCH ${MANYFOLD}/upload/1`).length;
    const result = upload(modelData);
    await uploadsStarted(before + 1);
    return { release, result, state: await pageState() };
  }

  it("saves progress for a reopened popup", async () => {
    const { release, result, state } = await startBlocked();
    expect(state).toMatchObject({ status: "uploading", progress: "Uploading 1 file(s)…" });
    release();
    expect((await result).success).toBe(true);
    expect(await importKeys()).toEqual([]);
  });

  it("keeps progress after a reload", async () => {
    const { release, result, state } = await startBlocked();
    await scrape(model());
    expect(await pageState()).toEqual(state);
    release();
    await result;
  });

  it("keeps progress when a reload cannot be read", async () => {
    const { release, result, state } = await startBlocked();
    await scrape(null, { needsReload: true });
    expect(await pageState()).toEqual(state);
    release();
    await result;
  });

  it("keeps progress after a hash change", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const release = blockUpload();
    const result = upload();
    for (let i = 0; i < 50; i++) await Promise.resolve();
    const state = await pageState();
    await tabUpdated({ url: `${PAGE}#profileId-1` });
    expect(await pageState()).toMatchObject({ status: "uploading", importId: state.importId });
    await vi.runAllTimersAsync();
    expect(browser.scripting.executeScript).not.toHaveBeenCalled();
    release();
    await result;
  });

  it("shows a different model as ready, and progress again on coming back", async () => {
    const release = blockUpload();
    settings.multiModelMode = "collection";
    const realSetTimeout = setTimeout;
    vi.stubGlobal("setTimeout", (fn) => realSetTimeout(fn, 0));
    const result = upload(model({ files: [file(10), file(11)] }));
    await uploadsStarted(1);

    await tabUpdated({ url: OTHER_PAGE });
    await scrape(other(), {}, OTHER_PAGE);
    const releaseSecond = blockUpload();
    release();
    await uploadsStarted(2);
    expect(await pageState()).toEqual({ status: "ready", modelData: other() });

    await tabUpdated({ url: PAGE });
    await scrape(model());
    expect(await pageState()).toMatchObject({ status: "uploading", progress: "Uploading profile 2 of 2…" });
    releaseSecond();
    await result;
  });

  it("refuses the same model twice", async () => {
    const { release, result } = await startBlocked();
    expect(await upload()).toEqual({ success: false, error: "This model is already being imported." });
    release();
    await result;
    expect(importedModels()).toHaveLength(1);
  });

  it("allows a different model", async () => {
    const { release, result } = await startBlocked();
    expect((await upload(other())).success).toBe(true);
    release();
    expect((await result).success).toBe(true);
    expect(importedModels().map((m) => m.name)).toEqual(["Other", "Benchy"]);
  });

  it("does not replace a newer import's progress", async () => {
    const first = await startBlocked();
    const second = await startBlocked(other());
    expect(second.state.importId).not.toBe(first.state.importId);
    first.release();
    await first.result;
    expect(await pageState()).toEqual(second.state);
    second.release();
    await second.result;
    expect((await pageState()).status).toBe("done");
  });

  it("shows the final result after navigation", async () => {
    const { release, result } = await startBlocked();
    await tabUpdated({ url: "https://example.com/" });
    expect(await pageState()).toEqual({ status: "idle" });
    release();
    await result;
    expect((await pageState()).status).toBe("done");
  });

  it("succeeds when the tab was closed", async () => {
    const { release, result } = await startBlocked();
    browser.action.setBadgeText.mockRejectedValue(new Error("No tab with id: 1"));
    release();
    expect((await result).success).toBe(true);
  });

  it("leaves no record when progress is saved late", async () => {
    const session = browser.storage.session;
    const realSet = session.set.getMockImplementation();
    session.set.mockImplementation(async (values) => {
      if (Object.values(values)[0].progress) await new Promise((r) => setTimeout(r, 5));
      return realSet(values);
    });
    await upload();
    await new Promise((r) => setTimeout(r, 50));
    expect(await importKeys()).toEqual([]);
    expect((await pageState()).status).toBe("done");
  });

  it("imports a model without a source URL", async () => {
    const { release, result } = await startBlocked(model({ sourceUrl: null }));
    expect((await upload(model({ sourceUrl: null, title: "Another" }))).success).toBe(true);
    release();
    expect((await result).success).toBe(true);
  });

  it("reports an interrupted import after a restart", async () => {
    await startBlocked();
    await loadWorker();
    expect(await pageState()).toEqual({ status: "error", error: INTERRUPTED });
    expect(await importKeys()).toEqual([]);
  });

  it("reports an interrupted import on coming back to its page", async () => {
    await startBlocked();
    await tabUpdated({ url: "https://example.com/" });
    await loadWorker();
    expect(await pageState()).toEqual({ status: "idle" });
    await scrape(model());
    expect(await pageState()).toEqual({ status: "error", error: INTERRUPTED });
    expect(await importKeys()).toEqual([]);
  });

  it("can start again after an interruption", async () => {
    await startBlocked();
    await loadWorker();
    expect((await upload()).success).toBe(true);
  });
});

describe("tab navigation", () => {
  const MODEL_URL = "https://makerworld.com/en/models/456-other";

  beforeEach(() => vi.useFakeTimers());

  it("clears the old page's state and badge", async () => {
    await send({ type: "SCRAPE_RESULT", modelData: model() }, { tab: { id: TAB } });
    await tabUpdated({ url: "https://example.com/" });
    expect(await pageState()).toEqual({ status: "idle" });
    expect(browser.storage.session.remove).toHaveBeenCalledWith(`tabState_${TAB}`);
    expect(badge()).toBe("");
    await vi.runAllTimersAsync();
    expect(browser.scripting.executeScript).not.toHaveBeenCalled();
  });

  it("injects the scraper once after SPA navigation to a model", async () => {
    await tabUpdated({ url: MODEL_URL });
    await tabUpdated({ url: `${MODEL_URL}#profileId-1` });
    expect(browser.scripting.executeScript).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    expect(browser.scripting.executeScript).toHaveBeenCalledExactlyOnceWith({ target: { tabId: TAB }, files: SCRIPTS });
  });

  it("does not inject when a real page load starts", async () => {
    await tabUpdated({ url: MODEL_URL });
    await tabUpdated({ status: "loading" });
    await vi.runAllTimersAsync();
    expect(browser.scripting.executeScript).not.toHaveBeenCalled();
  });

  it("does not inject when the page has already been scraped", async () => {
    await tabUpdated({ url: MODEL_URL });
    await send({ type: "SCRAPE_RESULT", modelData: model() }, { tab: { id: TAB } });
    await vi.runAllTimersAsync();
    expect(browser.scripting.executeScript).not.toHaveBeenCalled();
  });

  it("tolerates injection failures", async () => {
    browser.scripting.executeScript.mockRejectedValue(new Error("tab closed"));
    await tabUpdated({ url: MODEL_URL });
    await vi.runAllTimersAsync();
    expect(console.warn).toHaveBeenCalledWith("[Manyfold] SPA re-injection failed:", "tab closed");
    expect(await pageState()).toEqual({ status: "idle" });
  });
});
