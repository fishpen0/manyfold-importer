// @vitest-environment node
import { describe, it, expect, vi, afterEach } from "vitest";
import { downloadFile } from "../background/file-downloader.js";

afterEach(() => vi.unstubAllGlobals());

describe("downloadFile()", () => {
  it("fetches with the browser's cookies and returns the blob", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response("solid"));
    vi.stubGlobal("fetch", fetch);

    const blob = await downloadFile("https://cdn.example.com/a.stl", "a.stl");

    expect(await blob.text()).toBe("solid");
    expect(fetch).toHaveBeenCalledWith("https://cdn.example.com/a.stl", { credentials: "include" });
  });

  it("throws with the filename and status on an HTTP error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { status: 403 })));
    await expect(downloadFile("https://cdn.example.com/a.stl", "a.stl")).rejects.toThrow(/a\.stl \(403\)/);
  });

  it("rejects an empty file", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("")));
    await expect(downloadFile("https://cdn.example.com/a.stl", "a.stl")).rejects.toThrow("Empty file");
  });
});
