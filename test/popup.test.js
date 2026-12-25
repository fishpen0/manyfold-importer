import { describe, it, expect, vi } from "vitest";
import { $, loadPage } from "./helpers.js";

const TAB = 1;

const file = (name, extra = {}) => ({ name, fileExt: "3mf", isDesigner: false, ...extra });

const model = (overrides = {}) => ({
  title: "Benchy",
  creator: { name: "Ada" },
  license: "CC-BY-4.0",
  tags: ["boat"],
  coverImageUrl: "https://cdn.example.com/cover.jpg",
  files: [file("A"), file("B", { isDesigner: true, fileExt: "stl" }), file("C")],
  ...overrides,
});

const visibleView = () => {
  const visible = [...document.querySelectorAll(".view:not(.hidden)")];
  expect(visible).toHaveLength(1);
  expect(visible[0].classList.contains("active")).toBe(true);
  return visible[0].id.replace("view-", "");
};
const expectView = (name) => vi.waitFor(() => expect(visibleView()).toBe(name));
const checks = () => [...document.querySelectorAll("#fileList input")].map((c) => c.checked);
const sent = (type) => browser.runtime.sendMessage.mock.calls.map(([m]) => m).filter((m) => m.type === type);

/** Open the popup with the background reporting `state` and answering uploads with `uploadResult`. */
async function openPopup(state, { settings = {}, uploadResult } = {}) {
  loadPage("popup/popup.html");
  browser.storage.sync.get.mockImplementation(async (defaults) => ({ ...defaults, ...settings }));
  browser.runtime.sendMessage.mockImplementation(async ({ type }) => {
    if (type === "GET_PAGE_STATE") return state;
    if (type === "START_UPLOAD") return typeof uploadResult === "function" ? uploadResult() : uploadResult;
  });
  vi.resetModules();
  await import("../popup/popup.js");
  await vi.waitFor(() => expect(visibleView()).not.toBe("loading"));
}

const pushState = (state, tabId = TAB) =>
  browser.runtime.onMessage.addListener.mock.calls[0][0]({ type: "STATE_UPDATE", tabId, state });

describe("popup: views per state", () => {
  it.each([
    [undefined, "idle"],
    [{ status: "idle" }, "idle"],
    [{ status: "something-new" }, "idle"],
    [{ status: "needs_reload" }, "needs-reload"],
  ])("%o → %s", async (state, view) => {
    await openPopup(state);
    expect(visibleView()).toBe(view);
  });

  it("shows idle when there is no active tab", async () => {
    browser.tabs.query.mockResolvedValue([]);
    await openPopup(undefined);
    expect(visibleView()).toBe("idle");
    expect(sent("GET_PAGE_STATE")).toEqual([]);
  });

  it("shows upload progress", async () => {
    await openPopup({ status: "uploading", progress: "Downloading files…" });
    expect(visibleView()).toBe("uploading");
    expect($("progressText").textContent).toBe("Downloading files…");
  });

  it("links to the imported model", async () => {
    await openPopup({ status: "done", modelUrl: "https://m.example.com/models" });
    expect(visibleView()).toBe("done");
    expect($("newModelLink").href).toBe("https://m.example.com/models");
  });

  it.each([
    [{ imported: 1, total: 2, failed: 1 }, "1 of 2 profiles imported (1 failed)."],
    [{ imported: 0, total: 1, failed: 1 }, "0 of 1 profile imported (1 failed)."],
  ])("summarises a partial import: %o", async (counts, text) => {
    await openPopup({ status: "partial", collectionUrl: "https://m.example.com/collections/1", ...counts });
    expect(visibleView()).toBe("partial");
    expect($("partialText").textContent).toBe(text);
    expect($("partialCollectionLink").href).toBe("https://m.example.com/collections/1");
  });

  it("shows the error message", async () => {
    await openPopup({ status: "error", error: "Nope" });
    expect(visibleView()).toBe("error");
    expect($("errorMessage").textContent).toBe("Nope");
  });

  it("shows an error when the background cannot be reached", async () => {
    browser.tabs.query.mockRejectedValue(new Error("no background"));
    await openPopup(undefined);
    expect(visibleView()).toBe("error");
    expect($("errorMessage").textContent).toBe("no background");
  });

  it("follows live updates for its own tab only", async () => {
    await openPopup({ status: "idle" });
    pushState({ status: "needs_reload" }, TAB + 1);
    expect(visibleView()).toBe("idle");
    pushState({ status: "needs_reload" });
    expect(visibleView()).toBe("needs-reload");
  });

  it.each(["openSettings", "openOptions", "openOptionsError"])("%s opens the options page", async (id) => {
    await openPopup({ status: "idle" });
    $(id).click();
    expect(browser.runtime.openOptionsPage).toHaveBeenCalledOnce();
  });
});

describe("popup: model preview", () => {
  it("renders the model's details", async () => {
    await openPopup({ status: "ready", modelData: model() });
    expect(visibleView()).toBe("ready");
    expect($("modelTitle").textContent).toBe("Benchy");
    expect($("modelCreator").textContent).toBe("by Ada");
    expect($("modelLicense").textContent).toBe("CC-BY-4.0");
    expect($("modelTags").textContent).toBe("boat");
    expect([...document.querySelectorAll(".file-badge")].map((b) => b.className)).toEqual([
      "file-badge badge-3mf",
      "file-badge badge-stl",
      "file-badge badge-3mf",
    ]);
    expect($("coverImage").classList.contains("hidden")).toBe(false);
    $("coverImage").onerror();
    expect($("coverImage").classList.contains("hidden")).toBe(true);
  });

  it("uses placeholders for missing details", async () => {
    await openPopup({ status: "ready", modelData: { files: [file("A")] } });
    expect($("modelTitle").textContent).toBe("Untitled");
    expect($("modelCreator").textContent).toBe("Unknown creator");
    expect($("modelLicense").textContent).toBe("Not specified");
    expect($("modelTags").textContent).toBe("None");
    expect($("coverImage").classList.contains("hidden")).toBe(true);
    expect($("profileControls").classList.contains("hidden")).toBe(true);
  });

  it("collapses tags beyond the first twelve", async () => {
    const tags = Array.from({ length: 15 }, (_, i) => `t${i}`);
    await openPopup({ status: "ready", modelData: model({ tags }) });
    expect($("modelTags").children).toHaveLength(13);
    expect($("modelTags").lastChild.textContent).toBe("+3 more");
  });

  it("warns and blocks upload when there are no profiles", async () => {
    await openPopup({ status: "ready", modelData: model({ files: [] }) });
    expect($("noFilesWarning").classList.contains("hidden")).toBe(false);
    expect($("uploadBtn").disabled).toBe(true);
  });

  it.each([
    ["first", [true, false, false]],
    ["designer", [false, true, false]],
    ["all", [true, true, true]],
  ])("preselects profiles for the %s preference", async (profileSelection, expected) => {
    await openPopup({ status: "ready", modelData: model() }, { settings: { profileSelection } });
    expect(checks()).toEqual(expected);
  });

  it("All / None toggle every profile and the upload button", async () => {
    await openPopup({ status: "ready", modelData: model() });
    $("selectNoneBtn").click();
    expect(checks()).toEqual([false, false, false]);
    expect($("uploadBtn").disabled).toBe(true);
    $("selectAllBtn").click();
    expect(checks()).toEqual([true, true, true]);
    expect($("uploadBtn").disabled).toBe(false);
  });
});

describe("popup: actions", () => {
  it("uploads only the selected profiles", async () => {
    await openPopup(
      { status: "ready", modelData: model() },
      { uploadResult: { success: true, status: "done", modelUrl: "https://m.example.com/models" } }
    );
    $("file-check-2").click();
    $("uploadBtn").click();
    await expectView("done");

    const [message] = sent("START_UPLOAD");
    expect(message.tabId).toBe(TAB);
    expect(message.modelData.files.map((f) => f.name)).toEqual(["A", "C"]);
  });

  it("shows a failed upload, and Retry uploads again", async () => {
    await openPopup({ status: "ready", modelData: model() }, { uploadResult: { success: false, error: "Boom" } });
    $("uploadBtn").click();
    await expectView("error");
    expect($("errorMessage").textContent).toBe("Boom");

    $("retryBtn").click();
    await vi.waitFor(() => expect(sent("START_UPLOAD")).toHaveLength(2));
    await expectView("error");
  });

  it("Retry rescans the page when no model was read", async () => {
    await openPopup({ status: "error", error: "Nope" });
    $("retryBtn").click();
    await vi.waitFor(() => expect(sent("RESCAN_TAB")).toEqual([{ type: "RESCAN_TAB", tabId: TAB }]));
    expect(visibleView()).toBe("loading");
  });

  it("Reload reloads the active tab", async () => {
    await openPopup({ status: "needs_reload" });
    $("reloadBtn").click();
    await expectView("loading");
    expect(browser.tabs.reload).toHaveBeenCalledWith(TAB);
  });

  const duplicate = {
    status: "duplicate",
    existingUrl: "https://m.example.com/models/1",
    modelData: model({ files: [file("A")] }),
  };

  it("Import Anyway skips the duplicate check", async () => {
    await openPopup(duplicate, { uploadResult: { success: true, status: "done", modelUrl: "https://m.example.com/models" } });
    expect(visibleView()).toBe("duplicate");
    expect($("existingModelLink").href).toBe("https://m.example.com/models/1");

    $("uploadAnywayBtn").click();
    await expectView("done");
    expect(sent("START_UPLOAD")[0].modelData._skipDuplicateCheck).toBe(true);
  });

  it("shows an error when Import Anyway fails", async () => {
    await openPopup(duplicate, { uploadResult: { success: false } });
    $("uploadAnywayBtn").click();
    await expectView("error");
    expect($("errorMessage").textContent).toBe("Upload failed.");
  });

  it("keeps the duplicate view after an upload finds a duplicate", async () => {
    await openPopup(
      { status: "ready", modelData: model() },
      {
        uploadResult: () => {
          pushState(duplicate);
          return duplicate;
        },
      }
    );
    $("uploadBtn").click();
    await vi.waitFor(() => expect(sent("START_UPLOAD")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(visibleView()).toBe("duplicate");

    $("uploadAnywayBtn").click();
    await vi.waitFor(() => expect(sent("START_UPLOAD")).toHaveLength(2));
    expect(sent("START_UPLOAD")[1].modelData).toMatchObject({ _skipDuplicateCheck: true, title: "Benchy" });
  });

  it.each([
    ["an upload", { status: "ready", modelData: model() }, "uploadBtn"],
    ["Import Anyway", duplicate, "uploadAnywayBtn"],
  ])("follows %s that was accepted through state updates", async (_, state, button) => {
    await openPopup(state, { uploadResult: { accepted: true } });
    $(button).click();
    await vi.waitFor(() => expect(sent("START_UPLOAD")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(visibleView()).toBe("uploading");
    pushState({ status: "done", modelUrl: "https://m.example.com/models" });
    expect(visibleView()).toBe("done");
  });

  it("does not go back to progress when the result beats the reply", async () => {
    await openPopup(
      { status: "ready", modelData: model() },
      {
        uploadResult: () => {
          pushState({ status: "error", error: "Boom" });
          return { accepted: true };
        },
      }
    );
    $("uploadBtn").click();
    await expectView("error");
    await new Promise((r) => setTimeout(r, 0));
    expect($("errorMessage").textContent).toBe("Boom");
  });
});
