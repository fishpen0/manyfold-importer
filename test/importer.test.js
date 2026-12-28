// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MANYFOLD, INSTANCE_API, file, model, json, status, installNetwork } from "./import-fixtures.js";
import { runImport } from "../background/importer.js";

let net, onProgress;

const run = (modelData, settings = {}) =>
  runImport({
    modelData,
    settings: { manyfoldUrl: MANYFOLD, oauthClientId: "id", oauthClientSecret: "secret", ...settings },
    onProgress,
  });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  net = installNetwork();
  onProgress = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("runImport", () => {
  it("reports progress and finishes", async () => {
    expect(await run(model())).toEqual({ status: "done", modelUrl: `${MANYFOLD}/models` });
    expect(onProgress.mock.calls.map(([text]) => text)).toEqual([
      "Authenticating…",
      "Resolving download URLs…",
      "Downloading files…",
      "Creating model…",
      "Uploading 1 file(s)…",
    ]);
  });

  it("returns a duplicate without its files", async () => {
    net.routes[`GET ${MANYFOLD}/models`] = () => json({ member: [{ "@id": "/models/abc", name: "Benchy" }] });
    expect(await run(model())).toEqual({
      status: "duplicate",
      existingUrl: `${MANYFOLD}/models/abc`,
      modelData: model(),
    });
  });

  it("returns a partial collection import", async () => {
    // Skip the real pause between profiles
    const realSetTimeout = setTimeout;
    vi.stubGlobal("setTimeout", (fn) => realSetTimeout(fn, 0));
    net.routes[`GET ${INSTANCE_API}/10/f3mf`] = status(500);
    expect(await run(model({ files: [file(10), file(11)] }), { multiModelMode: "collection" })).toEqual({
      status: "partial",
      imported: 1,
      total: 2,
      failed: 1,
      collectionUrl: `${MANYFOLD}/collections/new`,
    });
  });

  it("returns an error state when a step fails", async () => {
    net.routes[`POST ${MANYFOLD}/models`] = status(422);
    expect(await run(model())).toEqual({ status: "error", error: expect.stringMatching(/Import failed.*422/) });
  });

  it("turns an unexpected exception into an error", async () => {
    expect(await run(model({ files: null }))).toEqual({ status: "error", error: expect.any(String) });
  });
});
