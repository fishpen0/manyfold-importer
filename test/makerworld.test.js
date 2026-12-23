import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "../content-scripts/base-scraper.js";

const PAGE_URL = "https://makerworld.com/en/models/123-benchy";

function design(overrides = {}) {
  return {
    id: 123,
    title: "Benchy",
    summary: "<p>A boat</p>",
    license: "BY-NC",
    tags: ["boat", { name: "test" }, { value: "calibration" }, {}],
    coverUrl: "https://cdn.example.com/cover.jpg",
    designCreator: { uid: 7, name: "Ada", handle: "ada" },
    defaultInstanceId: 11,
    designExtension: { model_files: [{ modelType: "stl" }, { modelType: "3mf" }] },
    instances: [
      {
        id: 10,
        title: "0.2mm",
        summary: "Fine",
        cover: "https://cdn.example.com/10.jpg",
        instanceCreator: { uid: 7, name: "Ada", handle: "ada" },
      },
      { id: 11, instanceCreator: { uid: 8, handle: "bob" } },
    ],
    ...overrides,
  };
}

const nextData = (d) => JSON.stringify({ props: { pageProps: { design: d } } });

function embed(d) {
  const el = document.createElement("script");
  el.id = "__NEXT_DATA__";
  el.type = "application/json";
  el.textContent = nextData(d);
  document.body.appendChild(el);
}

/** Inject the content script and return the SCRAPE_RESULT it sends. */
async function scrape() {
  vi.resetModules();
  await import("../content-scripts/makerworld.js");
  await vi.waitFor(() => expect(browser.runtime.sendMessage).toHaveBeenCalled());
  expect(browser.runtime.sendMessage).toHaveBeenCalledTimes(1);
  return browser.runtime.sendMessage.mock.calls[0][0];
}

beforeEach(() => {
  document.body.innerHTML = "";
  window.happyDOM.setURL(PAGE_URL);
  for (const level of ["log", "warn", "error"]) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("makerworld scraper", () => {
  it("does nothing outside model pages", async () => {
    window.happyDOM.setURL("https://makerworld.com/en/collections/5");
    embed(design());
    vi.resetModules();
    await import("../content-scripts/makerworld.js");
    await new Promise((r) => setTimeout(r, 0));
    expect(browser.runtime.sendMessage).not.toHaveBeenCalled();
  });

  it("normalizes the embedded design into ModelData", async () => {
    window.happyDOM.setURL(`${PAGE_URL}?from=search#profileId-11`);
    embed(design());

    const { type, modelData } = await scrape();

    expect(type).toBe("SCRAPE_RESULT");
    expect(modelData).toEqual({
      title: "Benchy",
      description: "<p>A boat</p>",
      sourceUrl: PAGE_URL,
      creator: { name: "Ada", profileUrl: "https://makerworld.com/@ada" },
      license: "CC-BY-NC-4.0",
      tags: ["boat", "test", "calibration"],
      coverImageUrl: "https://cdn.example.com/cover.jpg",
      files: [
        {
          instanceId: 10,
          name: "0.2mm",
          type: "model",
          fileExt: "3mf",
          downloadUrl: null,
          isDesigner: true,
          isDefault: false,
          contributor: { name: "Ada", profileUrl: "https://makerworld.com/@ada" },
          instanceDescription: "Fine",
          instanceCoverUrl: "https://cdn.example.com/10.jpg",
        },
        {
          instanceId: 11,
          name: "Profile 11",
          type: "model",
          fileExt: "3mf",
          downloadUrl: null,
          isDesigner: false,
          isDefault: true,
          contributor: { name: "bob", profileUrl: "https://makerworld.com/@bob" },
          instanceDescription: null,
          instanceCoverUrl: null,
        },
      ],
    });
  });

  it("uses stl when the design has no 3mf source files", async () => {
    embed(design({ designExtension: { model_files: [{ modelType: "stl" }] } }));
    const { modelData } = await scrape();
    expect(modelData.files.map((f) => f.fileExt)).toEqual(["stl", "stl"]);
  });

  it("marks the first profile as default when defaultInstanceId matches none", async () => {
    embed(design({ defaultInstanceId: 999 }));
    const { modelData } = await scrape();
    expect(modelData.files.map((f) => f.isDefault)).toEqual([true, false]);
  });

  it("falls back to tagsOriginal and coverLandscape", async () => {
    embed(design({ tags: undefined, tagsOriginal: ["orig"], coverUrl: undefined, coverLandscape: "wide.jpg" }));
    const { modelData } = await scrape();
    expect(modelData.tags).toEqual(["orig"]);
    expect(modelData.coverImageUrl).toBe("wide.jpg");
  });

  it("tolerates a design with only an id", async () => {
    document.title = "Page title";
    embed({ id: 123 });
    const { modelData } = await scrape();
    expect(modelData).toMatchObject({
      title: "Page title",
      description: "",
      creator: { name: null, profileUrl: null },
      license: null,
      tags: [],
      coverImageUrl: null,
      files: [],
    });
  });

  it("does not treat anonymous profiles as the designer's when both uids are missing", async () => {
    embed(design({ designCreator: {}, instances: [{ id: 1 }] }));
    const { modelData } = await scrape();
    expect(modelData.files[0]).toMatchObject({ isDesigner: false, contributor: null });
  });

  it("reports an error when the page has no design data", async () => {
    const message = await scrape();
    expect(message.modelData).toBeNull();
    expect(message.error).toMatch(/Could not read model data/);
  });
});

describe("makerworld scraper after SPA navigation (stale __NEXT_DATA__)", () => {
  beforeEach(() => embed(design({ id: 999, title: "Previous model" })));

  const page = (d) => ({
    text: async () => `<html><script id="__NEXT_DATA__" type="application/json">${nextData(d)}</script></html>`,
  });

  it("re-fetches the page and uses the fresh design", async () => {
    const fetch = vi.fn().mockResolvedValue(page(design({ title: "Current model" })));
    vi.stubGlobal("fetch", fetch);
    const { modelData } = await scrape();
    expect(modelData.title).toBe("Current model");
    expect(fetch).toHaveBeenCalledWith(PAGE_URL, { credentials: "include" });
  });

  it.each([
    ["the fetch fails", () => Promise.reject(new Error("offline"))],
    ["the fresh page has no __NEXT_DATA__", async () => ({ text: async () => "<html></html>" })],
    ["the fresh page is also for another design", async () => page(design({ id: 888 }))],
  ])("asks for a reload when %s", async (_, fetchImpl) => {
    vi.stubGlobal("fetch", vi.fn(fetchImpl));
    expect(await scrape()).toEqual({ type: "SCRAPE_RESULT", modelData: null, needsReload: true });
  });
});
