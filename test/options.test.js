import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { $, loadPage } from "./helpers.js";

const json = (body, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

// Not `:checked` — happy-dom caches that query and would serve options.js a stale result.
const checked = (name) =>
  [...document.querySelectorAll(`input[name="${name}"]`)].find((radio) => radio.checked)?.value;

async function openOptions(saved = {}) {
  loadPage("options/options.html");
  browser.storage.sync.get.mockImplementation(async (defaults) => ({ ...defaults, ...saved }));
  vi.resetModules();
  await import("../options/options.js");
  await vi.waitFor(() => expect(checked("profileSelection")).toBeDefined());
}

const credentials = {
  manyfoldUrl: "https://manyfold.example.com",
  oauthClientId: "id",
  oauthClientSecret: "secret",
};

async function testConnection() {
  $("testBtn").click();
  await vi.waitFor(() => expect($("testBtn").disabled).toBe(false));
}

afterEach(() => vi.unstubAllGlobals());

describe("options: loading and saving", () => {
  it("shows defaults on first run", async () => {
    await openOptions();
    expect($("manyfoldUrl").value).toBe("");
    expect(checked("profileSelection")).toBe("first");
    expect(checked("multiModelMode")).toBe("single");
    expect(checked("singleProfileCollection")).toBe("model");
  });

  it("restores saved settings", async () => {
    await openOptions({ ...credentials, multiModelMode: "collection", profileSelection: "all" });
    expect($("manyfoldUrl").value).toBe(credentials.manyfoldUrl);
    expect($("oauthClientSecret").value).toBe("secret");
    expect(checked("multiModelMode")).toBe("collection");
    expect(checked("profileSelection")).toBe("all");
  });

  it("saves trimmed values without the URL's trailing slash", async () => {
    await openOptions();
    $("manyfoldUrl").value = "  https://manyfold.example.com/ ";
    $("oauthClientId").value = " id ";
    document.querySelector('input[name="profileSelection"][value="designer"]').click();

    $("saveBtn").click();
    await vi.waitFor(() => expect($("status").textContent).toBe("Settings saved."));

    expect(browser.storage.sync.set).toHaveBeenCalledWith({
      manyfoldUrl: "https://manyfold.example.com",
      oauthClientId: "id",
      oauthClientSecret: "",
      defaultCollectionId: "",
      profileSelection: "designer",
      multiModelMode: "single",
      singleProfileCollection: "model",
    });
  });

  it("saves the default for a radio group with nothing selected", async () => {
    await openOptions();
    for (const radio of document.querySelectorAll('input[name="multiModelMode"]')) radio.checked = false;
    $("saveBtn").click();
    await vi.waitFor(() => expect(browser.storage.sync.set).toHaveBeenCalled());
    expect(browser.storage.sync.set.mock.calls[0][0].multiModelMode).toBe("single");
  });
});

describe("options: test connection", () => {
  let fetch;
  beforeEach(() => {
    fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
  });

  it("requires credentials before making any request", async () => {
    await openOptions({ manyfoldUrl: credentials.manyfoldUrl });
    await testConnection();
    expect($("status").textContent).toMatch(/Please fill in/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("lists collections and fills in the one that is clicked", async () => {
    await openOptions(credentials);
    fetch
      .mockResolvedValueOnce(json({ access_token: "tok" }))
      .mockResolvedValueOnce(json({ member: [] }))
      .mockResolvedValueOnce(json({ member: [{ "@id": "/collections/a", name: "Toys" }, { "@id": "/collections/b" }] }));

    await testConnection();

    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://manyfold.example.com/oauth/token",
      "https://manyfold.example.com/models",
      "https://manyfold.example.com/collections",
    ]);
    expect(fetch.mock.calls[1][1].headers).toEqual({
      Authorization: "Bearer tok",
      Accept: "application/vnd.manyfold.v0+json",
    });
    expect($("status").textContent).toBe("Connected! Found 2 collection(s).");
    expect($("collectionsWrap").classList.contains("hidden")).toBe(false);

    const chips = document.querySelectorAll(".collection-id");
    expect(chips).toHaveLength(2);
    chips[0].click();
    expect($("defaultCollectionId").value).toBe("/collections/a");
    expect(chips[0].textContent).toBe("✓ /collections/a");
  });

  it("still succeeds when collections cannot be listed", async () => {
    await openOptions(credentials);
    fetch
      .mockResolvedValueOnce(json({ access_token: "tok" }))
      .mockResolvedValueOnce(json({ member: [] }))
      .mockResolvedValueOnce(json({}, 403));
    await testConnection();
    expect($("status").textContent).toBe("Connected! Found 0 collection(s).");
    expect($("collectionsWrap").classList.contains("hidden")).toBe(true);
  });

  it("reports rejected credentials", async () => {
    await openOptions(credentials);
    fetch.mockResolvedValueOnce(json({ error: "invalid_client" }, 401));
    await testConnection();
    expect($("status").textContent).toMatch(/Authentication failed \(401\).*invalid_client/);
    expect($("status").classList.contains("error")).toBe(true);
  });

  it("points at OAuth scopes when auth works but the API refuses", async () => {
    await openOptions(credentials);
    fetch.mockResolvedValueOnce(json({ access_token: "tok" })).mockResolvedValueOnce(json({}, 403));
    await testConnection();
    expect($("status").textContent).toMatch(/403.*Check OAuth scopes/);
  });

  it("reports network errors and re-enables the button", async () => {
    await openOptions(credentials);
    fetch.mockRejectedValueOnce(new Error("offline"));
    await testConnection();
    expect($("status").textContent).toBe("offline");
    expect($("testBtn").textContent).toBe("Test Connection");
  });
});
