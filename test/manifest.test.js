// @vitest-environment node
import { readFileSync } from "fs";
import { describe, it, expect } from "vitest";

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));

describe("manifest", () => {
  it("declares a background entry for each browser", () => {
    expect(manifest.background).toEqual({
      scripts: ["background/service-worker.js"],
      service_worker: "background/service-worker.js",
      type: "module",
    });
  });

  it("sets minimum versions and the offscreen permission", () => {
    expect(manifest.minimum_chrome_version).toBe("148");
    expect(manifest.browser_specific_settings.gecko.strict_min_version).toBe("128.0");
    expect(manifest.permissions).toContain("offscreen");
  });
});
