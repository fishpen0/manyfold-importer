// @vitest-environment node
//
// Drives the background script through its real entry points (runtime messages
// and tab events), faking only browser.* and the network.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const TAB = 1;
const MANYFOLD = "https://manyfold.example.com";
const INSTANCE_API = "https://makerworld.com/api/v1/design-service/instance";
const SCRIPTS = ["content-scripts/base-scraper.js", "content-scripts/makerworld.js"];

let routes, requests, settings;

const json = (body, init) => Response.json(body, init);
const status = (code) => () => new Response("nope", { status: code });

const file = (id, extra = {}) => ({ instanceId: id, name: `Profile ${id}`, fileExt: "3mf", downloadUrl: null, ...extra });
const model = (overrides = {}) => ({
  title: "Benchy",
  description: "A boat",
  sourceUrl: "https://makerworld.com/en/models/123",
  creator: { name: "Ada" },
  license: "CC-BY-4.0",
  tags: ["boat"],
  coverImageUrl: null,
  files: [file(10)],
  ...overrides,
});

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

  // Happy-path network; tests override individual routes.
  routes = {
    [`POST ${MANYFOLD}/oauth/token`]: () => json({ access_token: "tok", expires_in: 3600 }),
    [`GET ${MANYFOLD}/models`]: () => json({ member: [] }),
    [`GET ${MANYFOLD}/collections`]: () => json({ member: [] }),
    [`POST ${MANYFOLD}/collections`]: () => json({ "@id": "http://localhost:3214/collections/new" }),
    [`POST ${MANYFOLD}/upload`]: () => new Response(null, { status: 201, headers: { Location: "/upload/1" } }),
    [`PATCH ${MANYFOLD}/upload/1`]: () => new Response(null, { status: 204 }),
    [`POST ${MANYFOLD}/models`]: () => new Response(null, { status: 202 }),
    [`GET ${INSTANCE_API}/10/f3mf`]: () => json({ name: "ten.3mf", url: "https://cdn.example.com/10" }),
    [`GET ${INSTANCE_API}/11/f3mf`]: () => json({ name: "eleven.3mf", url: "https://cdn.example.com/11" }),
    "GET https://cdn.example.com/10": () => new Response("ten"),
    "GET https://cdn.example.com/11": () => new Response("eleven"),
    "GET https://cdn.example.com/cover.jpg": () => new Response("jpg"),
  };
  requests = [];
  vi.stubGlobal("fetch", async (url, { method = "GET", body } = {}) => {
    const key = `${method} ${url}`;
    requests.push({ key, body });
    if (!routes[key]) throw new Error(`Unexpected request: ${key}`);
    return routes[key]();
  });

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

    it("stops and links to it, without persisting file blobs", async () => {
      expect(await upload()).toMatchObject({ status: "duplicate", existingUrl: `${MANYFOLD}/models/abc` });
      expect(importedModels()).toEqual([]);

      const saved = browser.storage.session.set.mock.lastCall[0][`tabState_${TAB}`];
      expect(saved.downloadedFiles).toHaveLength(1);
      expect(saved.downloadedFiles[0]).not.toHaveProperty("blob");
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
