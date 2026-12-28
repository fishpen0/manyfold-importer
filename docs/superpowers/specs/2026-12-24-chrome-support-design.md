# Chrome support: design

Date: 2026-12-24
Status: approved 2026-12-24

## Intent

Make Manyfold Importer work in Chrome as well as Firefox, from one codebase. The
request was to "also support Chrome"; no further reason was given.

The main obstacle is upload reliability. Chrome terminates an extension service
worker when a `fetch()` response takes more than 30 seconds to arrive, or when a
single event takes more than 5 minutes. Today each file is sent in one TUS PATCH,
and the `START_UPLOAD` message stays pending for the whole import, so large files
and multi-profile imports could be cut off.

## Goals

- The same features in Chrome 148+ and Firefox 128+.
- Imports in Chrome survive a single upload over 30 seconds and a total import
  over 5 minutes.
- Reopening the popup during an import shows its current progress.
- One source tree and one `manifest.json`, with no build step.

## Non-goals

- Chrome Web Store or addons.mozilla.org publishing. Installs stay unpacked.
- Chrome older than 148, or a `browser` polyfill.
- Safari. Other Chromium browsers may work but are not tested.
- New sites, TUS resume/retry, or better duplicate detection.
- Narrowing existing permissions (see Later).

## Anti-goals

- Regressing Firefox, or restructuring its upload lifecycle to suit Chrome.
- Keeping Chrome's service worker alive with timers or dummy API calls.

## Constraints

Checked against the Chrome and MDN docs on 2026-12-24:

- `browser.*` and promise-returning `onMessage` listeners work from Chrome 148.
- Chrome 121+ ignores `background.scripts`. Firefox 121+ runs
  `background.scripts` even when `service_worker` is present.
- Offscreen documents can use only the `runtime` extension API. An extension can
  have one open at a time. Only the `AUDIO_PLAYBACK` reason limits their lifetime.
- `createDocument()` resolves after the page's initial load.
- `runtime.getContexts()` works from Chrome 116. `offscreen.hasDocument()` needs
  Chrome 150, so do not use it.
- Chrome messages are JSON-serialized, so Blobs cannot cross them.
- Extension requests to hosts covered by host permissions are treated as
  same-site for cookies.

Not yet verified; step 1 of the build order tests these:

- MakerWorld accepts extension-origin requests from Chrome with the user's session.
- Firefox tolerates the unknown `offscreen` permission in the manifest.
- A Manyfold server on the local network is reachable. Chromium says Local Network
  Access does not apply to extensions with host permissions, but service workers
  have had bugs here.

## Approaches

| Approach | Trade-off |
|---|---|
| **Offscreen page (chosen)** | Avoids the worker limits. Needs the `offscreen` permission and a Chrome-only path. |
| Chunked uploads in the worker | One path for both browsers, but needs keepalive workarounds, and any termination loses in-memory files. |
| Port as is | Smallest change, but large imports are unreliable. |

The offscreen page was recommended, and the go-ahead to write this doc was given
on that basis.

## Design

### Manifest

- Add `"service_worker": "background/service-worker.js"` beside the existing
  `scripts` entry. Keep `"type": "module"`.
- Add `"minimum_chrome_version": "148"`.
- Add the `offscreen` permission.

### Components

| File | Responsibility |
|---|---|
| `background/importer.js` (new) | The import itself: resolve URLs, download, duplicate check, upload, collection mode. Uses `fetch` only, no `browser.*`. |
| `background/service-worker.js` | Message routing, settings, tab state, badges, SPA re-injection, and choosing where the import runs. |
| `offscreen/offscreen.html`, `offscreen/offscreen.js` (new) | Chrome only. Receives an import job, calls the importer, and reports back. |
| `popup/popup.js` | Handles the new `accepted` reply. |

`importer.js` takes its code from `service-worker.js` with its logic unchanged:

```js
runImport({ modelData, settings, onProgress }) // → Promise<terminal state>
```

It always resolves to a `done`, `partial`, `duplicate`, or `error` state.
Unexpected exceptions become `error`. `duplicate` no longer carries
`downloadedFiles`: "Import Anyway" already downloads the files again, so nothing
uses them.

### Choosing where the import runs

If `browser.offscreen` exists, use the offscreen page. Otherwise run the import in
the background script. Do not check the browser name.

**Firefox:** `START_UPLOAD` still resolves with the final result. Its pending reply
is part of how the import runs today, so this design does not change it.

**Chrome:** `START_UPLOAD` returns `{ accepted: true }` once the job is handed off.
The popup then stays on the progress view and follows `STATE_UPDATE`. Missing
settings, or a failure to open the page, still return `{ success: false, error }`.

### Chrome flow

1. The popup sends `START_UPLOAD`. The worker loads and checks the settings.
2. The worker makes sure the offscreen page exists, using reason `BLOBS`.
3. The worker saves `{ status: "uploading", importId, progress, modelData }`.
4. The worker sends `RUN_IMPORT` to the page, which acknowledges it immediately.
5. The page sends `IMPORT_PROGRESS` messages, then one `IMPORT_FINISHED`.
6. The worker saves each state, notifies the popup, and sets the badge at the end.
7. The worker closes the page when no imports remain.

| New message | From → to | Payload |
|---|---|---|
| `RUN_IMPORT` | worker → offscreen | `{ target: "offscreen", importId, tabId, modelData, settings }` |
| `IMPORT_PROGRESS` | offscreen → worker | `{ importId, tabId, progress }` |
| `IMPORT_FINISHED` | offscreen → worker | `{ importId, tabId, state }` |

Every extension page receives runtime messages, so the offscreen listener must
return `undefined` synchronously for anything not addressed to it; it must not be
an `async` function. The worker accepts `IMPORT_*` only when `sender.tab` is absent.

Settings, including the OAuth secret, travel in `RUN_IMPORT` because the page
cannot read storage. Content scripts do not receive these messages. Do not log them.

### State rules

These apply to both browsers:

- Progress is saved to `storage.session`, not just sent to the popup.
- Active imports are recorded in `storage.session` by `importId`, with their tab,
  MakerWorld design ID (from `sourceUrl`), model data and latest progress. A record
  is removed when its import finishes.
- **Same model:** a reload, a hash change, or leaving and coming back must not
  offer Send again while that model is importing from that tab. The tab keeps or
  returns to `uploading` with the latest progress. This changes
  `handleScrapeResult` and the `tabs.onUpdated` handler.
- **Different model:** the tab shows the new page as usual and the first import
  continues. Its progress is recorded but not shown, because progress reaches the
  tab only while the tab's state has the same `importId`.
- **Second import from the same tab:** allowed for a different model. `START_UPLOAD`
  for a model already importing from that tab does not start another import; it
  returns `{ success: false, error }` saying it is already in progress.
- The final result is saved and shown on the tab, as it is today, unless the tab is
  `uploading` a different import. In that case it is only logged.
- If a recorded import is no longer running, the tab changes to an error: "Import
  was interrupted. Check Manyfold before retrying." It does not retry automatically,
  since some files may have arrived. In Chrome, "not running" means no offscreen
  page exists; in Firefox, it means the background script has restarted since.
- A closed tab must not turn a successful import into an error, for example when
  setting its badge fails.

These apply to Chrome:

- Concurrent imports share one offscreen page. The active-import records let the
  worker track them across its own restarts.
- Opening and closing the page is serialized, so a new import cannot be handed to
  a page that is closing.

## Testing

Automated, with Vitest:

- Existing worker tests keep passing on the Firefox path, apart from assertions
  about `downloadedFiles`.
- Importer tests cover each terminal state and progress reporting.
- Chrome-path tests cover handoff, progress, completion, page reuse and closing,
  concurrent imports, and a worker restart mid-import.
- State-rule tests cover reload, hash change, leaving and returning, a second
  import from the same tab, and interruption, in both browsers' paths.
- Popup tests cover the `accepted` reply and reopening mid-import.

Manual:

| Check | Chrome | Firefox |
|---|---|---|
| Import a small model while logged in | ✓ | ✓ |
| Collection import with several profiles | ✓ | ✓ |
| Duplicate, then Import Anyway | ✓ | ✓ |
| Close and reopen the popup mid-import | ✓ | ✓ |
| Reload the model page mid-import | ✓ | ✓ |
| One upload taking over 30 seconds | ✓ | |
| An import taking over 5 minutes | ✓ | |
| Manyfold on a local network address | ✓ | |

A throttled local server can stand in for Manyfold in the two duration checks.

## Build order

1. **Check the unknowns.** Make the manifest changes and import a small model in
   Chrome. From a bare offscreen page, also request a MakerWorld download URL and
   reach a Manyfold server on a local network address. Load the extension in Firefox.
   This step and the manual checks need a person with a logged-in MakerWorld session
   and a real Manyfold server.
2. **Extract `importer.js`**, with Firefox behaviour unchanged.
3. **Add the state rules**, including saved progress.
4. **Add the offscreen page** and the Chrome path.
5. **Update the popup.**
6. **Run the manual checks**, then update `README.md` and `AGENTS.md`.

Stop and revisit this design if step 1 fails:

- **MakerWorld rejects the requests:** the likely alternative is fetching download
  URLs from the content script, which runs on MakerWorld's own origin.
- **Firefox rejects the permission:** each browser would need its own manifest,
  which means adding a build step.
- **Chrome cannot reach a local Manyfold server:** this blocks the work, since
  self-hosted servers are often on a local network. The likely alternative is a
  permission prompt from the options page.

## Left to the builder

- Internal function names, `importId` format, and test file layout.
- How page opening and closing is serialized.
- Exact progress and error wording, beyond what is quoted here.

## Later

If this goes to the Chrome Web Store, remove the `cookies` permission, which no
code appears to use, and consider replacing `<all_urls>` with an optional host
permission requested when the Manyfold URL is saved.
