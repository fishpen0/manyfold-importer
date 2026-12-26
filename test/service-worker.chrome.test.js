// @vitest-environment node
//
// The background worker as Chrome runs it: imports are handed to an offscreen
// page, faked here, and come back as messages.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MANYFOLD, model, installNetwork } from "./import-fixtures.js";

const TAB = 1;
const PAGE = "https://makerworld.com/en/models/123-benchy";
const INTERRUPTED = { status: "error", error: "Import was interrupted. Check Manyfold before retrying." };
const DONE = { status: "done", modelUrl: `${MANYFOLD}/models` };

let settings, requests, pageOpen, jobs, handOff;

async function loadWorker() {
  vi.resetModules();
  await import("../background/service-worker.js");
}
const send = (message, sender = {}) => browser.runtime.onMessage.addListener.mock.lastCall[0](message, sender);
const upload = (modelData = model(), tabId = TAB) => send({ type: "START_UPLOAD", modelData, tabId });
const pageState = (tabId = TAB) => send({ type: "GET_PAGE_STATE", tabId });
const scrape = (modelData = model()) => send({ type: "SCRAPE_RESULT", modelData }, { tab: { id: TAB, url: PAGE } });
const navigate = (url) => browser.tabs.onUpdated.addListener.mock.lastCall[0](TAB, { url }, {});
const progress = (job, text) =>
  send({ type: "IMPORT_PROGRESS", importId: job.importId, tabId: job.tabId, progress: text });
const finish = (job, state = DONE, sender) =>
  send({ type: "IMPORT_FINISHED", importId: job.importId, tabId: job.tabId, state }, sender);
const importKeys = async () =>
  Object.keys(await browser.storage.session.get(null)).filter((key) => key.startsWith("import_"));
const badge = () => browser.action.setBadgeText.mock.lastCall?.[0].text;

beforeEach(async () => {
  settings = { manyfoldUrl: MANYFOLD, oauthClientId: "id", oauthClientSecret: "secret" };
  browser.storage.sync.get.mockImplementation(async (defaults) => ({ ...defaults, ...settings }));
  ({ requests } = installNetwork());

  pageOpen = false;
  browser.offscreen = {
    createDocument: vi.fn(async () => {
      if (pageOpen) throw new Error("Only a single offscreen document may be created.");
      pageOpen = true;
    }),
    closeDocument: vi.fn(async () => {
      if (!pageOpen) throw new Error("No current offscreen document.");
      pageOpen = false;
    }),
  };
  browser.runtime.getURL = (path) => `chrome-extension://test/${path}`;
  browser.runtime.getContexts = vi.fn(async () => (pageOpen ? [{}] : []));

  jobs = [];
  handOff = async () => ({ received: true });
  browser.runtime.sendMessage.mockImplementation(async (message) => {
    if (message.type !== "RUN_IMPORT") return;
    if (!pageOpen) throw new Error("Receiving end does not exist.");
    jobs.push(message);
    return handOff();
  });

  await loadWorker();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Chrome: handing off an import", () => {
  it("hands off and replies at once", async () => {
    expect(await upload()).toEqual({ accepted: true });
    expect(browser.offscreen.createDocument).toHaveBeenCalledExactlyOnceWith({
      url: "offscreen/offscreen.html",
      reasons: ["BLOBS"],
      justification: expect.any(String),
    });
    expect(jobs).toEqual([
      {
        target: "offscreen",
        type: "RUN_IMPORT",
        importId: expect.any(String),
        tabId: TAB,
        modelData: model(),
        settings: expect.objectContaining(settings),
      },
    ]);
    expect(requests).toEqual([]);
    expect(await pageState()).toMatchObject({ status: "uploading", importId: jobs[0].importId });
  });

  it("still checks settings", async () => {
    settings.oauthClientId = "";
    expect(await upload()).toEqual({ success: false, error: expect.stringMatching(/not configured/) });
    expect(browser.offscreen.createDocument).not.toHaveBeenCalled();
  });

  it("reports a failed page", async () => {
    browser.offscreen.createDocument.mockRejectedValue(new Error("no page"));
    expect(await upload()).toEqual({ success: false, error: expect.stringMatching(/no page/) });
    expect(await importKeys()).toEqual([]);
  });

  it.each([
    ["is not delivered", async () => { throw new Error("lost"); }],
    ["is not acknowledged", async () => undefined],
  ])("reports a job that %s", async (_, reply) => {
    handOff = reply;
    expect(await upload()).toEqual({ success: false, error: expect.stringMatching(/Could not start the import/) });
    expect((await pageState()).status).toBe("error");
    expect(await importKeys()).toEqual([]);
    expect(pageOpen).toBe(false);
  });

  it("keeps the secret out of storage", async () => {
    await upload();
    await progress(jobs[0], "Downloading files…");
    await finish(jobs[0]);
    expect(browser.storage.session.set).toHaveBeenCalled();
    expect(JSON.stringify(browser.storage.session.set.mock.calls)).not.toContain("secret");
  });
});

describe("Chrome: following an import", () => {
  it("records progress and the result", async () => {
    await upload();
    await progress(jobs[0], "Downloading files…");
    expect(await pageState()).toMatchObject({ status: "uploading", progress: "Downloading files…" });
    expect(pageOpen).toBe(true);
    await finish(jobs[0]);
    expect(await pageState()).toEqual(DONE);
    expect(badge()).toBe("✓");
    expect(pageOpen).toBe(false);
  });

  it("ignores import messages from tabs", async () => {
    await upload();
    await finish(jobs[0], DONE, { tab: { id: TAB } });
    expect((await pageState()).status).toBe("uploading");
  });

  it("shares one page between tabs", async () => {
    await upload();
    await upload(model(), 2);
    expect(browser.offscreen.createDocument).toHaveBeenCalledOnce();
    await finish(jobs[0]);
    expect(pageOpen).toBe(true);
    await finish(jobs[1]);
    expect(pageOpen).toBe(false);
  });

  it("does not hand a job to a closing page", async () => {
    await upload();
    let closed;
    browser.offscreen.closeDocument.mockImplementation(async () => {
      await new Promise((r) => (closed = r));
      pageOpen = false;
    });
    const finishing = finish(jobs[0]);
    await vi.waitFor(() => expect(closed).toBeDefined());
    const next = upload(model(), 2);
    await new Promise((r) => setTimeout(r, 5));
    expect(jobs).toHaveLength(1);
    closed();
    await finishing;
    expect(await next).toEqual({ accepted: true });
    expect(browser.offscreen.createDocument).toHaveBeenCalledTimes(2);
    expect(jobs).toHaveLength(2);
  });

  it("survives a worker restart", async () => {
    await upload();
    await loadWorker();
    expect((await pageState()).status).toBe("uploading");
    await finish(jobs[0]);
    expect(await pageState()).toEqual(DONE);
    expect(pageOpen).toBe(false);
  });
});

describe("Chrome: a lost page", () => {
  it("is reported as an interrupted import", async () => {
    await upload();
    pageOpen = false;
    expect(await pageState()).toEqual(INTERRUPTED);
    expect(await importKeys()).toEqual([]);
  });

  it("does not make old imports look alive once a new one starts", async () => {
    await upload();
    pageOpen = false;
    expect(await upload(model(), 2)).toEqual({ accepted: true });
    expect(await pageState()).toEqual(INTERRUPTED);
    expect((await pageState(2)).status).toBe("uploading");
    await finish(jobs[1]);
    expect(pageOpen).toBe(false);
  });

  it("is still reported on coming back after a new import started", async () => {
    await upload();
    await navigate("https://example.com/");
    pageOpen = false;
    await upload(model(), 2);
    expect(await pageState()).toEqual({ status: "idle" });
    await scrape();
    expect(await pageState()).toEqual(INTERRUPTED);
    await finish(jobs[1]);
    expect(pageOpen).toBe(false);
  });

  it("lets the same model be imported again", async () => {
    await upload();
    pageOpen = false;
    expect(await upload()).toEqual({ accepted: true });
    expect(await pageState()).toMatchObject({ status: "uploading", importId: jobs[1].importId });
    expect(await importKeys()).toHaveLength(1);
  });
});

describe("Chrome: the tab during an import", () => {
  beforeEach(async () => {
    await upload();
    await progress(jobs[0], "Downloading files…");
  });
  const expectProgress = async () =>
    expect(await pageState()).toMatchObject({ importId: jobs[0].importId, progress: "Downloading files…" });

  it("keeps progress after a reload", async () => {
    await scrape();
    await expectProgress();
  });

  it("keeps progress after a hash change", async () => {
    await navigate(`${PAGE}#profileId-1`);
    await expectProgress();
  });

  it("returns to progress on coming back", async () => {
    await navigate("https://example.com/");
    expect(await pageState()).toEqual({ status: "idle" });
    await navigate(PAGE);
    await expectProgress();
  });

  it("refuses the same model twice", async () => {
    expect(await upload()).toEqual({ success: false, error: "This model is already being imported." });
    expect(jobs).toHaveLength(1);
  });
});
