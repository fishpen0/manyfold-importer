// @vitest-environment node
import { describe, it, expect } from "vitest";
import {
  designIdOf,
  findImport,
  getImport,
  listImports,
  removeImport,
  saveImport,
} from "../background/active-imports.js";

const record = { importId: "a", tabId: 1, designId: "123", modelData: { title: "Benchy" }, progress: "Starting…" };

describe("active imports", () => {
  it.each([
    ["https://makerworld.com/en/models/456-other#profileId-1", "456"],
    ["https://makerworld.com/en/models/456", "456"],
    ["https://example.com/en/models/456", null],
    [null, null],
  ])("designIdOf(%s) is %s", (url, id) => expect(designIdOf(url)).toBe(id));

  it("finds an import by tab and design", async () => {
    await saveImport(record);
    expect(await getImport("a")).toEqual(record);
    expect(await findImport(1, "123")).toEqual(record);
    expect(await findImport(2, "123")).toBeNull();
    expect(await findImport(1, "456")).toBeNull();
    await removeImport("a");
    expect(await listImports()).toEqual([]);
    expect(await getImport("a")).toBeNull();
  });

  it("lists only imports, not tab state", async () => {
    await browser.storage.session.set({ tabState_1: { status: "ready" } });
    await saveImport(record);
    expect(await listImports()).toEqual([record]);
  });

  it("never matches an import without a design ID", async () => {
    await saveImport({ ...record, designId: null });
    expect(await findImport(1, null)).toBeNull();
  });
});
