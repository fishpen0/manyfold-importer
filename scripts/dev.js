// Opens a browser with the extension loaded, and reloads it when the code changes.
// Usage: node scripts/dev.js firefox|chrome
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Run through npx rather than installed: its dependencies fail npm audit
const WEB_EXT = "web-ext@10.10.0";

const isMac = process.platform === "darwin";
// Kept outside the repo so sign-ins and settings survive restarts and new checkouts
const profiles = join(homedir(), isMac ? "Library/Caches" : ".cache", "manyfold-importer-dev");

const targets = {
  firefox: ["--target", "firefox-desktop", "--firefox-profile", join(profiles, "firefox"), "--keep-profile-changes"],
  chrome: ["--target", "chromium", "--chromium-profile", join(profiles, "chrome"), "--keep-profile-changes"],
};

const browser = process.argv[2];
if (!Object.hasOwn(targets, browser)) {
  console.error("Usage: node scripts/dev.js firefox|chrome");
  process.exit(1);
}

const env = { ...process.env };
if (isMac && browser === "firefox") {
  // web-ext reads the user's Firefox profile list, which macOS may block. The
  // profile here is always our own, so give it an empty home folder instead.
  env.HOME = join(profiles, "home");
  env.npm_config_cache ??= join(homedir(), ".npm");
}
mkdirSync(join(profiles, "home"), { recursive: true, mode: 0o700 });

const args = [
  "--yes",
  WEB_EXT,
  "run",
  ...targets[browser],
  "--profile-create-if-missing",
  "--start-url", "https://makerworld.com/",
  "--ignore-files", "test/**", "docs/**", "scripts/**", "coverage/**", "*.md", "package*.json",
];
spawn("npx", args, { stdio: "inherit", env, shell: process.platform === "win32" }).on("exit", (code) => {
  process.exitCode = code ?? 1;
});
