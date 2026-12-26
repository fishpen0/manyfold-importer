# AGENTS.md

Context for AI agents working on this repo.

## What this is

A Firefox and Chrome WebExtension (Manifest V3, requires Firefox 128+ or Chrome 148+) that scrapes 3D model pages and uploads
the model + metadata to a user-configured Manyfold instance via its REST API.
Modeled after NZB Donkey / Torrent Control — one click, no leaving the page.

Currently supports Makerworld only. Architecture is designed to add Printables,
Thingiverse, and Cults3D scrapers as drop-in modules.

## Architecture

```
manifest.json                 # MV3 manifest, host permissions, content script matches
background/
  service-worker.js           # Message router; owns tab state and badges; starts imports
  importer.js                 # The import itself; fetch only, no browser.*
  active-imports.js           # Records of running imports in storage.session
  offscreen-page.js           # Chrome only: opens, closes and messages the offscreen page
  manyfold-api.js             # OAuth client_credentials + REST client
  file-downloader.js          # fetch() with credentials: "include"
content-scripts/
  base-scraper.js             # Shared helpers (window.ManyfoldScraper)
  makerworld.js               # Site-specific scraper, posts SCRAPE_RESULT
offscreen/
  offscreen.{html,js}         # Chrome only: runs importer.js and reports to the worker
popup/
  popup.{html,css,js}         # Model preview + send button + result states
options/
  options.{html,css,js}       # Manyfold URL, OAuth creds, default collection
icons/                        # 16/32/48/128 PNG icons
```

### Data flow

1. User loads a Makerworld model page.
2. `makerworld.js` content script runs at `document_idle`, reads `__NEXT_DATA__`
   from the DOM, fetches presigned file URLs, sends `SCRAPE_RESULT` to the
   background worker.
3. Background stores the model data keyed by `tabId` and sets a green badge.
4. User clicks the toolbar icon → popup queries `GET_PAGE_STATE` for the
   active tab, renders the preview.
5. User clicks "Send to Manyfold" → popup sends `START_UPLOAD`. Background
   authenticates against Manyfold (OAuth client credentials), downloads files
   via `credentials: "include"` (uses Makerworld session cookies), TUS-uploads
   all files (including cover image) to `/upload`, then `POST /models` links
   them all in one request. Manyfold processes the import asynchronously (202).
   Firefox runs this in the background script, Chrome in the offscreen page.
6. Background saves progress and the final state per tab, and streams both to the
   popup via `STATE_UPDATE` messages.

### One codebase, two browsers

- `manifest.json` declares both `background.scripts` (Firefox) and
  `background.service_worker` (Chrome); each browser ignores the other's key.
- Chrome 148 is the minimum because it added `browser.*` and promise-returning
  `onMessage` listeners. There is no polyfill.
- Chrome stops a service worker when a fetch response takes over 30 seconds or an
  event takes over 5 minutes, so imports run in an offscreen page. Its only
  extension API is `runtime`. Detect it with `browser.offscreen`, not by browser name.
- The offscreen `onMessage` listener must not be `async`: it would answer messages
  meant for the worker.
- `START_UPLOAD` resolves with the final result in Firefox. In Chrome it resolves
  with `{ accepted: true }` and the result arrives as a `STATE_UPDATE`.

### Active imports

- Each running import has an `import_<importId>` record in `storage.session`. Never
  put settings in it: they include the OAuth secret.
- Every change to tab or import state goes through `serialize()` in the worker.
  Never hold that queue for the length of an import.
- A tab stays `uploading` through reloads and hash changes, and returns to it when
  the user comes back to that model. The same model can't be imported twice at once
  from one tab.
- A record whose import is no longer running is reported as interrupted, never
  retried, since some files may already be in Manyfold.

### Message contract

All cross-component communication goes through `browser.runtime.sendMessage`.
Message types handled by the background:

| Type             | From            | Payload                              | Returns                |
|------------------|-----------------|--------------------------------------|------------------------|
| `GET_PAGE_STATE` | popup           | `{ tabId }`                          | state object           |
| `START_UPLOAD`   | popup           | `{ modelData, tabId }`               | `{ success, ... }`, a `duplicate` state, or `{ accepted }` |
| `RESCAN_TAB`     | popup           | `{ tabId }`                          | —                      |
| `SCRAPE_RESULT`  | content script  | `{ modelData, error?, needsReload? }` | —                     |
| `IMPORT_PROGRESS` | offscreen      | `{ importId, tabId, progress }`      | —                      |
| `IMPORT_FINISHED` | offscreen      | `{ importId, tabId, state }`         | —                      |
| `STATE_UPDATE`   | background→popup| `{ tabId, state }`                   | —                      |
| `RUN_IMPORT`     | background→offscreen | `{ target: "offscreen", importId, tabId, modelData, settings }` | `{ received: true }` |

The popup must pass `tabId` explicitly because messages from extension pages
don't carry `sender.tab` — only messages from content scripts do.

### State shapes (per-tab)

```
{ status: "idle" }
{ status: "ready",     modelData }
{ status: "needs_reload" }
{ status: "uploading", importId, progress, modelData }
{ status: "duplicate", existingUrl, modelData }
{ status: "done",      modelUrl }
{ status: "partial",   imported, total, failed, collectionUrl }
{ status: "error",     error }
```

## Normalized `ModelData`

Every scraper must produce this shape. Add sites by writing a new content
script that emits this and wiring it up in `manifest.json` content_scripts:

```js
{
  title:       string,
  description: string,           // HTML or markdown
  sourceUrl:   string,           // canonical page URL
  creator:     { name, profileUrl },
  license:     string,           // SPDX-normalized when possible
  tags:        string[],
  coverImageUrl: string | null,
  files: [{ name, type: "model"|"image", fileExt: "3mf"|"stl"|..., downloadUrl }],
}
```

## Makerworld specifics (learned the hard way)

### Field names are camelCase, not snake_case

Despite what older scrapers/Apify docs claim, the live `__NEXT_DATA__` uses:
- `designCreator` (not `design_creator`)
- `coverUrl` (not `cover_url`)
- `designExtension` (not `design_extension`)
- `tagsOriginal`, `coverLandscape`, etc.

The exception: inside `designExtension`, the nested keys ARE snake_case
(`model_files`, `design_pictures`). Don't normalize blindly.

### Where the model data lives

`window.__NEXT_DATA__.props.pageProps.design` — NOT in React Query's
`dehydratedState`. There is no `dehydratedState` on model pages.

### File download endpoint

```
GET /api/v1/design-service/instance/{instance.id}/f3mf
  → { name, url }   where url is a 5-min presigned S3 link
```

The endpoint uses the user's session cookie (no Bearer token needed). The
`instance.id` field — **not** `profileId` — is what the path expects.

For STL-only models, `/instance/{id}/stl` is the likely path but is unverified
as of this writing.

### File list location

`design.designExtension.model_files` is a top-level array, NOT per-instance.
Each file has `modelType: "3mf" | "stl"`, `modelName`, `modelSize`. The
`modelUrl` field in `__NEXT_DATA__` is always empty — you must hit the
endpoint above to get a real URL.

### Picking files

User preference: prefer 3MF; include STL only if no 3MF exists. The current
scraper makes one endpoint call per instance per format.

## Manyfold API specifics

The live API spec is at `/api` on any Manyfold instance (Swagger UI). The
source of truth is the GitHub repo: specs in `spec/requests/api/v0/` and
serializers/deserializers in `app/serializers/manyfold_api/v0/`.

- **API version**: v0 (not v1). The spec calls it unstable/pre-v1.
- **MIME type**: `application/vnd.manyfold.v0+json` for both `Accept` and
  `Content-Type`. Sending `application/json` will get you the HTML response
  instead — the routes are shared with the web UI and differentiated by Accept.
- **Paths**: routes are at the root — `/models`, `/collections`, `/creators`,
  `/upload` — with NO `/api/v0/` prefix.
- **Response shape**: JSON-LD, not JSON:API. Lists return `{ member: [...] }`.
  Individual items return `{ "@id", "@type", name, description, ... }`.
- **Auth**: OAuth 2 client_credentials. Scopes: `public read write upload`.
  `POST {base}/oauth/token`. Token TTL honored with a 60s safety margin.
- **Upload flow** (TUS protocol, https://tus.io):
  1. `POST /upload` with `Tus-Resumable: 1.0.0`, `Upload-Length: <bytes>` →
     201 with `Location` header containing the upload URL.
  2. `PATCH <location>` with `Content-Type: application/offset+octet-stream`,
     `Upload-Offset: 0` — stream all bytes in one request.
  3. `POST /models` with `{ name, description, keywords, files: [{id, name}],
     "spdx:license": {licenseId}, isPartOf: [{"@id": collectionPath}] }` →
     202 Accepted, **no body**. Import is processed asynchronously.
- **No immediate model URL**: `POST /models` returns 202 with no body. We link
  to `${manyfoldUrl}/models` (the list) as the "done" URL.
- **Collection IDs**: the `@id` field from the collection list (e.g.
  `/collections/abc123`) is what goes in `isPartOf`. Store this in
  `defaultCollectionId` settings — not a bare numeric ID.
- **Duplicate check**: best-effort title match against the first page of
  `/models`. The check is skipped when `modelData._skipDuplicateCheck` is set.
- **host_permissions**: must include `<all_urls>` since the Manyfold instance
  URL is user-configured. This is the same pattern as NZBDonkey, Torrent
  Control, and similar self-hosted companion extensions.

## CSS gotcha — view switching

All view containers start with `class="view hidden"`. The `.hidden` class uses
`display: none !important`, which overrides `.view.active { display: block }`.
The `showView()` helper must BOTH add `active` AND remove `hidden`. If you add
a new view, follow this pattern or it'll render blank.

## Testing workflow

`npm test` runs the Vitest suite, which fakes `browser.*` and the network.
`test/service-worker.test.js` covers the Firefox path and
`test/service-worker.chrome.test.js` the Chrome one. The manual loop is:

1. Run `npm run dev:firefox` or `npm run dev:chrome`. `scripts/dev.js` opens a kept,
   separate profile through web-ext and reloads the extension when code changes.
   Cloudflare can block MakerWorld in browsers driven by automation (Marionette, CDP), so
   a person has to do the logged-in checks in these windows.
2. Make changes. A reload interrupts a running import.
3. Navigate to a Makerworld model page (e.g. `makerworld.com/en/models/1888017-...`).
4. Open browser console (F12) to see `[Manyfold]` log lines from the scraper.
5. Click the toolbar icon. Watch the popup state.
6. For background-worker logs: in `about:debugging`, click **Inspect** on the
   extension to open the background script's DevTools. In Chrome, use the links on
   the extension's card. An open worker inspector keeps the worker alive, so close it
   when testing long uploads.

### Debugging with Chrome MCP (if available)

If working through Claude with the Claude-in-Chrome MCP tool, you can drive a
real logged-in browser to inspect Makerworld's DOM / network without installing
the extension. Useful for verifying scraper assumptions before coding them.
The MCP redacts JWT tokens and presigned URL query strings from output — split
URLs at `?` to see just the path structure.

## Things NOT to do

- **Don't add a background-script User-Agent header.** `navigator` exists in
  service workers but adding a custom `User-Agent` is forbidden by the fetch
  spec and silently fails or warns. Use `credentials: "include"` and let
  Firefox handle headers.
- **Don't try `webRequest` blocking on Manifest V3.** Firefox still allows it
  but the codebase doesn't need it — content scripts have full DOM access on
  the user's logged-in page, and the background can do authenticated fetches
  to first-party endpoints with the cookie jar.
- **Don't reintroduce a "Bambu token" localStorage scrape.** The earlier scraper
  tried to extract a Bearer token from localStorage to call `api.bambulab.com`
  directly. That path is fragile and unnecessary — the Makerworld `/api/v1/
  design-service/instance/{id}/f3mf` endpoint accepts session cookies and
  returns the same presigned URL.
- **Don't generate documentation files (READMEs, CHANGELOGs) unless asked.**
  Code comments should be sparse — only when the WHY isn't obvious.
- **Don't `cd` into the project dir in Bash calls.** It's the working dir already.

## Adding a new site

1. Create `content-scripts/<site>.js`. Use `window.ManyfoldScraper` helpers.
2. Produce the normalized `ModelData` object and call `reportModelData(...)`.
3. Add the site's URL pattern to `manifest.json` content_scripts.
4. Add the site's host to `host_permissions`.
5. Extend `designIdOf` in `background/active-imports.js` to recognise the site's model
   URLs. Without it, a reload mid-import offers Send again.
6. If the site's API needs more than session cookies, document why in this file.

## Open follow-ups

- STL fallback endpoint path is guessed (`/instance/{id}/stl`) — needs verification.
- Cover image is included in the TUS upload batch; Manyfold should auto-detect
  it as the preview image based on MIME type — unverified in practice.
- No retry on transient TUS upload failures; currently fails the whole import.
- License normalizer in `base-scraper.js` is a tiny lookup table — extend as
  new licenses are encountered.
- Duplicate detection is title-only and first-page-only. A source URL stored
  in `description` can't be searched via the API. May improve if Manyfold adds
  a search/filter endpoint.
