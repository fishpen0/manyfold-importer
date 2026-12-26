# Chrome Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run Manyfold Importer in Chrome 148+ and Firefox 128+ from one source tree, with imports that survive Chrome's service worker limits.

**Architecture:** The import moves out of the background worker into a `browser.*`-free module. Firefox runs it in the background script; Chrome runs it in an offscreen page that reports back by message. The worker owns all state and records active imports in `storage.session`.

**Tech Stack:** Plain ES modules, WebExtensions MV3, Vitest 5, happy-dom.

**Spec:** `docs/superpowers/specs/2026-12-24-chrome-support-design.md`

## Global Constraints

- Chrome 148+ (`"minimum_chrome_version": "148"`); Firefox `strict_min_version` stays `128.0`.
- One `manifest.json`, no build step, no `browser` polyfill, no new dependencies.
- Choose the path with `browser.offscreen`, never by browser name.
- No keepalive timers or dummy API calls.
- Do not use `offscreen.hasDocument()` (needs Chrome 150). Use `runtime.getContexts()`.
- Never log settings or write them to `storage.session`; they include the OAuth secret.
- In Firefox, `START_UPLOAD` still resolves with the final result.
- Commits: one-line conventional commits, with no co-author or attribution lines.
- Keep code comments sparse: only where the why isn't obvious.

## Review Focus

1. A progress message is still being saved when the import finishes: no leftover record may remain (Task 3).
2. A model has no `sourceUrl`: it still imports and never matches another import (Task 3).
3. The offscreen page crashes, then the user starts a new import: the old import becomes interrupted instead of looking alive (Task 5).
4. Handing the job to the page fails: the user sees an error and nothing stays `uploading` (Task 5).
5. The OAuth secret must not reach `storage.session` through an import record (Task 5).

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `manifest.json` | modify | Entries for both browsers |
| `background/importer.js` | create | The import, using `fetch` only |
| `background/active-imports.js` | create | Import records in `storage.session` |
| `background/offscreen-page.js` | create | Open, find, close and message the offscreen page |
| `background/service-worker.js` | modify | Routing, tab state, badges, choosing the path |
| `offscreen/offscreen.html`, `offscreen/offscreen.js` | create | Run a job in Chrome and report back |
| `popup/popup.js` | modify | Handle `{ accepted: true }` |
| `test/setup.js` | modify | Working in-memory `storage.session` |
| `test/import-fixtures.js` | create | Model and network fakes shared by tests |

The popup change comes before the offscreen page, unlike the spec's build order, so no commit leaves Chrome showing a false "Upload failed."

---

### Task 1: Manifest and unknowns check

**Files:**
- Modify: `manifest.json`
- Test: `test/manifest.test.js`

- [ ] **Step 1: Install dependencies and confirm a clean baseline**

Run: `npm ci && npm test`
Expected: all tests pass.

- [ ] **Step 2: Write the failing test**

```js
const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));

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
```

- [ ] **Step 3: Run `npx vitest run test/manifest.test.js`.** Expected: FAIL.

- [ ] **Step 4: Edit `manifest.json`** to match the test. Change nothing else.

- [ ] **Step 5: Run `npm test`.** Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add manifest.json test/manifest.test.js
git commit -m "feat: declare chrome background worker and offscreen permission"
```

- [ ] **Step 7: HUMAN CHECKPOINT. Do not start Task 2 until these pass.**

This needs a logged-in MakerWorld session and a real Manyfold server.

1. In Chrome, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and pick the repo folder. Enter the Manyfold settings and import a small model. Expected: it appears in Manyfold.
2. On the extension's card, open the service worker inspector and run this. It borrows the options page as a temporary offscreen page:

   ```js
   await browser.offscreen.createDocument({ url: "options/options.html", reasons: ["BLOBS"], justification: "Test" });
   ```

3. Inspect the offscreen `options/options.html` view listed on the card. In its console, with a real instance ID and a Manyfold server on a local network address:

   ```js
   (await fetch("https://makerworld.com/api/v1/design-service/instance/INSTANCE_ID/f3mf", { credentials: "include" })).status
   (await fetch("http://LAN_ADDRESS/models", { headers: { Accept: "application/vnd.manyfold.v0+json" } })).status
   ```

   Expected: `200` for the first. Any HTTP status, including 401, passes the second; a thrown error fails.
4. In Firefox, load the extension from `about:debugging` and import a small model. Expected: it loads and imports. A warning about the `offscreen` permission is fine.

If any check fails, stop and return to "Stop and revisit" in the spec.

---

### Task 2: Extract the importer

**Files:**
- Create: `background/importer.js`, `test/import-fixtures.js`, `test/importer.test.js`
- Modify: `background/service-worker.js`, `test/service-worker.test.js`

**Interfaces:**
- Produces: `runImport({ modelData, settings, onProgress }): Promise<State>`, where `onProgress(text: string)` and `State` is one of:
  - `{ status: "done", modelUrl }`
  - `{ status: "partial", imported, total, failed, collectionUrl }`
  - `{ status: "duplicate", existingUrl, modelData }`
  - `{ status: "error", error }`
- Produces in the worker: `toReply(state)`, which returns `{ success: true, ...state }` for `done` and `partial`, `{ success: false, error }` for `error`, and the state itself for `duplicate`.
- Produces in `test/import-fixtures.js`: `MANYFOLD`, `INSTANCE_API`, `file(id, extra)`, `model(overrides)`, `json(body, init)`, `status(code)`, and `installNetwork(): { routes, requests }`, moved from `test/service-worker.test.js`. `installNetwork` stubs global `fetch`.

- [ ] **Step 1: Move the fixtures** and run `npm test`. Expected: PASS with no assertion changes.

- [ ] **Step 2: Write the failing importer tests** in `test/importer.test.js` (`// @vitest-environment node`). `run(modelData, settings)` calls `runImport` with a `vi.fn()` as `onProgress`.

```js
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
    status: "duplicate", existingUrl: `${MANYFOLD}/models/abc`, modelData: model(),
  });
});

it("returns a partial collection import", async () => {
  net.routes[`GET ${INSTANCE_API}/10/f3mf`] = status(500);
  expect(await run(model({ files: [file(10), file(11)] }), { multiModelMode: "collection" })).toEqual({
    status: "partial", imported: 1, total: 2, failed: 1, collectionUrl: `${MANYFOLD}/collections/new`,
  });
});

it("turns an unexpected exception into an error", async () => {
  expect(await run(model({ files: null }))).toEqual({ status: "error", error: expect.any(String) });
});
```

Skip the one-second pause in the partial test the way the existing collection tests do.

- [ ] **Step 3: Run `npx vitest run test/importer.test.js`.** Expected: FAIL, module not found.

- [ ] **Step 4: Create `background/importer.js`.** Move `fetchInstanceUrl`, `resolveDownloadUrl`, and the bodies of `handleStartUpload` (after the settings check), `performCollectionUpload` and `performUpload`. Keep the logic, messages and one-second pause. Replace `notifyPopup` progress with `onProgress`, and return states instead of setting tab state or badges. Catch unexpected exceptions in `runImport` and return `{ status: "error", error: e.message }`.

- [ ] **Step 5: Update the worker.** `handleStartUpload` checks settings, sets the tab to `uploading`, awaits `runImport`, saves the result, notifies the popup, sets the badge, and returns `toReply(state)`. Badges stay as today: `✓` green for `done`, `~` amber for `partial`, `!` red for `error`, unchanged for `duplicate`. Delete `stripBlobs`.

- [ ] **Step 6: Update the duplicate worker test.** Rename it "stops and links to it", and replace the `downloadedFiles` assertions with `expect(saved).not.toHaveProperty("downloadedFiles")`.

- [ ] **Step 7: Run `npm test`.** Expected: PASS, with no other worker assertions changed.

- [ ] **Step 8: Commit**

```bash
git add background test
git commit -m "refactor: extract import logic from the background worker"
```

---

### Task 3: Track active imports

**Files:**
- Create: `background/active-imports.js`, `test/active-imports.test.js`
- Modify: `background/service-worker.js`, `test/setup.js`, `test/service-worker.test.js`

**Interfaces:**
- Consumes: `runImport`, `toReply` from Task 2.
- Produces in `background/active-imports.js`:
  - `ImportRecord = { importId, tabId, designId, modelData, progress }`
  - `designIdOf(url): string | null`, from `https://makerworld.com/.../models/<digits>`
  - `saveImport(record)`, `removeImport(importId)`, `getImport(importId): ImportRecord | null`, `listImports(): ImportRecord[]`, `findImport(tabId, designId): ImportRecord | null`; all async
  - One storage key per record, `import_<importId>`, so concurrent imports never rewrite each other
- Produces in the worker, for Task 5:
  - `serialize(fn): Promise`, one queue for every state change; a rejection must not block later calls
  - `beginImport(modelData, settings, tabId): Promise<{ importId } | { error }>`
  - `recordProgress(importId, text)` and `finishImport(importId, state)`
  - `isRunning(importId): Promise<boolean>`, backed here by an in-memory `Set`
  - `markInterrupted(record)`

- [ ] **Step 1: Make the fake `storage.session` work.** In `test/setup.js`, back `get`, `set` and `remove` with a `Map` rebuilt per test, still wrapped in `vi.fn`. `get(null)` returns everything; `get(key)` returns only that key when present. Run `npm test`. Expected: PASS.

- [ ] **Step 2: Write failing tests for `active-imports.js`**

```js
it.each([
  ["https://makerworld.com/en/models/456-other#profileId-1", "456"],
  ["https://makerworld.com/en/models/456", "456"],
  ["https://example.com/en/models/456", null],
  [null, null],
])("designIdOf(%s) is %s", (url, id) => expect(designIdOf(url)).toBe(id));

it("finds an import by tab and design", async () => {
  await saveImport(record); // { importId: "a", tabId: 1, designId: "123", ... }
  expect(await findImport(1, "123")).toEqual(record);
  expect(await findImport(2, "123")).toBeNull();
  await removeImport("a");
  expect(await listImports()).toEqual([]);
});

it("never matches an import without a design ID", async () => {
  await saveImport({ ...record, designId: null });
  expect(await findImport(1, null)).toBeNull();
});
```

- [ ] **Step 3: Run them.** Expected: FAIL. Implement the module, then run again. Expected: PASS.

- [ ] **Step 4: Write failing state-rule tests** in `test/service-worker.test.js`. `blockUpload()` makes the TUS PATCH route wait and returns a function that releases it. `scrape(modelData)` sends `SCRAPE_RESULT` from `TAB`. `model()` has design ID `123`; `other` is a model with `sourceUrl` `.../models/456`.

```js
describe("while an import is running", () => {
  it("saves progress for a reopened popup", async () => {
    const release = blockUpload();
    const result = upload();
    await vi.waitFor(async () => expect((await pageState()).progress).toBe("Uploading 1 file(s)…"));
    release();
    expect((await result).success).toBe(true);
    expect(await sessionKeys("import_")).toEqual([]);
  });
});
```

Add these in the same block, each asserting exactly this:

| Test | Assertion |
|---|---|
| keeps progress after a reload | after `scrape(model())`, state is `uploading` with the same `importId` |
| keeps progress when a reload cannot be read | `SCRAPE_RESULT` with `needsReload`, sent with the `sender.tab.url` of model 123, stays `uploading` |
| keeps progress after a hash change | after `tabUpdated` with `/models/123#profileId-1`, state is `uploading` |
| shows a different model as ready | after navigating to and scraping `other`, state is `ready`, and later progress leaves it `ready` |
| returns to progress on coming back | then navigating to and scraping `model()` gives `uploading` with the latest progress |
| refuses the same model twice | second `upload()` is `{ success: false, error: "This model is already being imported." }` and one model is created |
| allows a different model | `upload(other)` succeeds while the first is blocked |
| does not replace a newer import's progress | when the first finishes while `other` uploads, state keeps the second `importId` |
| shows the final result after navigation | when the import finishes on another page that is not uploading, state is `done` |
| succeeds when the tab was closed | with `setBadgeText` rejecting, the reply still has `success: true` |
| leaves no record when progress is saved late | delay `storage.session.set` for a progress save; after the import finishes, no `import_` keys remain |
| imports a model without a source URL | `upload(model({ sourceUrl: null }))` succeeds |
| reports an interrupted import | with a stored `uploading` state and record, reload the worker; `pageState()` is `{ status: "error", error: "Import was interrupted. Check Manyfold before retrying." }` and the record is gone |
| reports an interrupted import on coming back | the same, but with the tab on another page: scraping that model gives the same error |

- [ ] **Step 5: Run `npx vitest run test/service-worker.test.js`.** Expected: the new tests FAIL.

- [ ] **Step 6: Implement the rules in the worker**

- Run `GET_PAGE_STATE`, `SCRAPE_RESULT`, the state changes in `tabs.onUpdated`, and every begin, progress and finish through `serialize`. Never hold the queue while `runImport` runs.
- `beginImport`: look for the same tab and design ID. If that import is running, return the "already being imported" error; if not, remove its record and continue. Then save the record and the tab state `{ status: "uploading", importId, progress: "Starting…", modelData }`. Use `crypto.randomUUID()` for the ID.
- `recordProgress`: do nothing if the record is gone. Update the record, then update and notify the tab only if its state has the same `importId`.
- `finishImport`: remove the record. If the tab is `uploading` a different `importId`, log only the title and status. Otherwise save, notify and set the badge, catching badge errors.
- `handleScrapeResult`: take the design ID from `modelData?.sourceUrl ?? sender.tab?.url`. If a record matches, restore `uploading` from it with the `↑` badge when it is running, or call `markInterrupted` when it is not.
- `tabs.onUpdated`: if the new URL matches a running import in that tab, restore it in the same way and skip clearing and re-injection. Otherwise behave as today, including cancelling the timer on `loading`.
- `GET_PAGE_STATE`: if the state is `uploading` and its record is missing or not running, mark it interrupted.

- [ ] **Step 7: Run `npm test`.** Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add background test
git commit -m "feat: keep import progress across reloads and navigation"
```

---

### Task 4: Popup handles accepted imports

**Files:**
- Modify: `popup/popup.js` (`startUpload`, `forceUpload`)
- Test: `test/popup.test.js`

**Interfaces:**
- Consumes: a `START_UPLOAD` reply that may be `{ accepted: true }`, followed by `STATE_UPDATE`.
- Produces: `handleUploadResult(result)`, used by both functions.

- [ ] **Step 1: Write the failing tests**

```js
it("follows an accepted upload through state updates", async () => {
  await openPopup({ status: "ready", modelData: model() }, { uploadResult: { accepted: true } });
  $("uploadBtn").click();
  await vi.waitFor(() => expect(sent("START_UPLOAD")).toHaveLength(1));
  await new Promise((r) => setTimeout(r, 0));
  expect(visibleView()).toBe("uploading");
  pushState({ status: "done", modelUrl: "https://m.example.com/models" });
  expect(visibleView()).toBe("done");
});

it("does not go back to progress when the result beats the reply", async () => {
  await openPopup({ status: "ready", modelData: model() }, {
    uploadResult: () => { pushState({ status: "error", error: "Boom" }); return { accepted: true }; },
  });
  $("uploadBtn").click();
  await expectView("error");
  await new Promise((r) => setTimeout(r, 0));
  expect(visibleView()).toBe("error");
});
```

Repeat the first test for `uploadAnywayBtn`, starting from the existing `duplicate` state.

- [ ] **Step 2: Run `npx vitest run test/popup.test.js`.** Expected: FAIL; the accepted uploads show the error view.

- [ ] **Step 3: Implement `handleUploadResult(result)`.** Do nothing when `result?.accepted`. Otherwise keep the behaviour in `startUpload` today. Remove `currentDownloadedFiles`, which nothing reads, and `downloadedFiles` from the test's `duplicate` state.

- [ ] **Step 4: Run `npm test`.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add popup/popup.js test/popup.test.js
git commit -m "feat(popup): follow imports that finish in the background"
```

---

### Task 5: Run Chrome imports in an offscreen page

**Files:**
- Create: `offscreen/offscreen.html`, `offscreen/offscreen.js`, `background/offscreen-page.js`
- Modify: `background/service-worker.js`, `vitest.config.js` (add `offscreen/**/*.js` to coverage)
- Test: `test/offscreen.test.js`, `test/service-worker.chrome.test.js`

**Interfaces:**
- Consumes: `runImport` (Task 2), and the worker functions and records from Task 3.
- Produces in `background/offscreen-page.js`:
  - `usesOffscreen(): boolean`, which is `Boolean(browser.offscreen)`
  - `pageExists(): Promise<boolean>`, using `runtime.getContexts` with `OFFSCREEN_DOCUMENT` and the page's full URL
  - `ensurePage(): Promise<boolean>`, true if it had to create the page
  - `closePage(): Promise<void>`
  - `sendJob({ importId, tabId, modelData, settings }): Promise<void>`, which throws unless the page replies `{ received: true }`
- Messages: `RUN_IMPORT` with `target: "offscreen"`, `IMPORT_PROGRESS { importId, tabId, progress }`, and `IMPORT_FINISHED { importId, tabId, state }`.

- [ ] **Step 1: Write failing tests for the page** in `test/offscreen.test.js`, using `installNetwork()` and the listener registered on import.

```js
it("ignores messages meant for others", () => {
  expect(listener({ type: "GET_PAGE_STATE", tabId: 1 })).toBeUndefined();
  expect(listener({ type: "STATE_UPDATE", tabId: 1, state: {} })).toBeUndefined();
});

it("acknowledges a job at once, then reports progress and the result", async () => {
  expect(await listener(job)).toEqual({ received: true });
  await vi.waitFor(() => expect(sent("IMPORT_FINISHED")).toEqual([
    { type: "IMPORT_FINISHED", importId: "a", tabId: 1, state: { status: "done", modelUrl: `${MANYFOLD}/models` } },
  ]));
  expect(sent("IMPORT_PROGRESS")[0]).toEqual({
    type: "IMPORT_PROGRESS", importId: "a", tabId: 1, progress: "Authenticating…",
  });
});
```

- [ ] **Step 2: Run them.** Expected: FAIL. Then create the page. `offscreen.html` loads only `<script type="module" src="offscreen.js"></script>`. The listener must not be `async`. Catch and log failed sends without logging the job. Run again. Expected: PASS.

- [ ] **Step 3: Write failing worker tests** in `test/service-worker.chrome.test.js`. Add a fake `browser.offscreen` whose `createDocument` and `closeDocument` control what `runtime.getContexts` returns, plus `runtime.getURL`. `runtime.sendMessage` answers `RUN_IMPORT` with `{ received: true }`.

| Test | Assertion |
|---|---|
| hands off and replies at once | reply is `{ accepted: true }`; `createDocument` got `url: "offscreen/offscreen.html"` and `reasons: ["BLOBS"]`; the worker made no `fetch` calls |
| still checks settings | with a missing setting, the reply matches `/not configured/` and no page opens |
| records progress and the result | after `IMPORT_PROGRESS` then `IMPORT_FINISHED`, `pageState()` shows each in turn, the badge is `✓`, and the page is closed |
| ignores import messages from tabs | `IMPORT_FINISHED` with `sender.tab` leaves the state `uploading` |
| shares one page between tabs | two uploads call `createDocument` once; the page closes only after both finish |
| does not hand a job to a closing page | start an upload while `closeDocument` is pending; the page is recreated before `RUN_IMPORT` is sent |
| survives a worker restart | reload the worker mid-import; `pageState()` stays `uploading`, and `IMPORT_FINISHED` gives `done` |
| reports a lost page as interrupted | with the page gone, `pageState()` is the interrupted error |
| marks old imports interrupted after a crash | with the page gone, uploading in tab 2 leaves tab 1 with the interrupted error |
| reports a failed page | with `createDocument` rejecting, the reply is `{ success: false, error }` and no `import_` key remains |
| reports a failed handoff | with `RUN_IMPORT` rejecting, the reply is `{ success: false, error }`, state is `error`, no `import_` key remains, and the page is closed |
| keeps the secret out of storage | no `storage.session.set` call contains `"secret"` when serialized |

Also run the "keeps progress after a reload", "keeps progress after a hash change", "returns to progress on coming back" and "refuses the same model twice" cases from Task 3 here.

- [ ] **Step 4: Run `npx vitest run test/service-worker.chrome.test.js`.** Expected: FAIL.

- [ ] **Step 5: Implement the Chrome path**

- `beginImport`, when `usesOffscreen()`: call `ensurePage()` before saving anything. If it created the page, every existing record is dead, so call `markInterrupted` on each. Send the job after saving the record and state. If sending fails, remove the record, set the tab to `error`, close the page if no records remain, and return `{ error }`.
- `isRunning`: return `pageExists()` when `usesOffscreen()`; otherwise use the `Set`.
- `START_UPLOAD`: return `{ accepted: true }` after `beginImport` when `usesOffscreen()`. Leave the Firefox path as it is.
- Route `IMPORT_PROGRESS` and `IMPORT_FINISHED` through `serialize` to `recordProgress` and `finishImport`, only when `sender.tab` is absent.
- After `finishImport`, still inside the queue, close the page if `listImports()` is empty. Sharing the queue with `beginImport` prevents the closing race.

- [ ] **Step 6: Run `npm test`.** Expected: PASS, with the Firefox tests unchanged.

- [ ] **Step 7: Commit**

```bash
git add background offscreen test vitest.config.js
git commit -m "feat: run chrome imports in an offscreen page"
```

---

### Task 6: Manual checks and docs

**Files:**
- Modify: `README.md`, `AGENTS.md`

- [ ] **Step 1: HUMAN CHECKPOINT. Reload the extension in both browsers and run the spec's manual table.**

For the two duration checks, inspect the offscreen page while an import runs and set a slow custom upload speed in its Network panel. Choose a speed that makes one file take over 30 seconds, then use several profiles to pass 5 minutes. Keep the service worker inspector closed, because an open inspector keeps the worker alive and hides the problem.

Expected: every row passes. Fix any failure with a new failing test first.

- [ ] **Step 2: Update `README.md`.** Add a Chrome 148+ badge and requirement, the unpacked install steps from Task 1, and the Chrome reload step under Development. Say that the worker hands uploads to an offscreen page in Chrome.

- [ ] **Step 3: Update `AGENTS.md`.** Cover:
  - both browsers and their minimum versions
  - the new files, the three new messages, and `{ accepted: true }`
  - `importId` and `progress` in the state shapes, `downloadedFiles` removed, and the missing `partial` and `needs_reload` states added
  - the active-import rules and the single queue
  - why Chrome uses an offscreen page, and that its listener must not be `async`
  - Chrome testing steps, and the existing automated tests, since the file still says there are none

- [ ] **Step 4: Run `npm test`.** Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add README.md AGENTS.md
git commit -m "docs: cover chrome support"
```
