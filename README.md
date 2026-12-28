<div align="center">

![Manyfold Importer](docs/header.png)

# Manyfold Importer

**One-click 3D model imports from [MakerWorld](https://makerworld.com) straight into your self-hosted [Manyfold](https://manyfold.app) library.**

[![Firefox](https://img.shields.io/badge/Firefox-128%2B-FF7139?logo=firefoxbrowser&logoColor=white)](https://www.mozilla.org/firefox/)
[![Chrome](https://img.shields.io/badge/Chrome-148%2B-4285F4?logo=googlechrome&logoColor=white)](https://www.google.com/chrome/)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-blue)](https://extensionworkshop.com/documentation/develop/manifest-v3-migration-guide/)
[![Coverage](https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2Ffishpen0%2Fmanyfold-importer%2Fbadges%2Fcoverage.json)](https://github.com/fishpen0/manyfold-importer/actions/workflows/coverage-badge.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

</div>

---

Browse a model on MakerWorld, click the toolbar icon, and the design — files, cover
image, description, tags, license, and creator — is uploaded to your own Manyfold
instance over its REST API. No downloading to disk, no re-uploading by hand, no
leaving the page. Inspired by companion extensions like NZB Donkey and Torrent Control.

## Features

- **One-click import** — scrapes the model page and sends everything to Manyfold from the toolbar popup.
- **Full metadata** — title, description, tags, SPDX-normalized license, creator, and cover image carry over.
- **Multi-profile support** — import a single profile, all profiles, or just those by the original designer.
- **Collection mode** — group a multi-profile design into its own Manyfold sub-collection, or flatten it into one model.
- **Default collection** — automatically file imports into a collection of your choice.
- **Duplicate detection** — best-effort title check so you don't import the same model twice.
- **Uses your sessions** — downloads files with your existing MakerWorld login; nothing is proxied through a third party.

> Currently supports **MakerWorld**. The scraper architecture is built to add Printables, Thingiverse, and Cults3D as drop-in modules.

## Requirements

- **Firefox 128+** (Manifest V3 / ESR baseline) or **Chrome 148+**.
- A reachable, self-hosted **Manyfold** instance (API v0).

## Installation

> Not yet on addons.mozilla.org or the Chrome Web Store. Install from source for now.

### Firefox (temporary install)

1. Clone this repo.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Click **Load Temporary Add-on…** and select `manifest.json` from the repo.

The extension stays loaded until you restart Firefox.

### Chrome (unpacked install)

1. Clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the repo folder.

## Setup

After installing, open the extension's **Settings** (the options page) and configure:

1. **Instance URL** — the base URL of your Manyfold instance, e.g. `https://manyfold.example.com`.
2. **OAuth Client ID / Secret** — in Manyfold, go to **Settings → OAuth Applications** and create an
   application. Set the redirect URI to `https://localhost` and grant the `public`, `read`, `write`, and `upload` scopes.
   Paste the generated client ID and secret here.
3. **Default Collection ID** *(optional)* — the collection to file imports into automatically, written as the
   path from its URL (e.g. `/collections/abc123`). After **Test Connection**, you can click a collection's
   ID in the list to fill this in. Leave blank to skip.
4. Click **Test Connection** to confirm Manyfold accepts the credentials.

You can also tune import behavior (which profiles to select by default, single-model vs.
collection mode) on the same page.

## Usage

1. Open any MakerWorld model page (`makerworld.com/.../models/...`).
2. The toolbar icon shows a green badge once the page has been scraped.
3. Click the icon to open the popup and preview the model.
4. Pick which profiles/files to include, then click **Send to Manyfold**.
5. Watch the progress; Manyfold processes the import asynchronously and the popup
   links you to your models list when it's queued.

## How it works

A content script reads the model data from the page, fetches presigned file URLs
using your MakerWorld session, and hands off to a background service worker. The
worker authenticates to Manyfold via OAuth client-credentials, streams each file
(and the cover image) using the [TUS](https://tus.io) resumable-upload protocol,
then links them in a single `POST /models` request. Chrome stops background
workers during long uploads, so there the worker hands the import to a hidden
offscreen page.

```
MakerWorld page ──scrape──▶ background worker ──OAuth + TUS upload──▶ Manyfold
```

For a deeper dive into the architecture, message contract, and the MakerWorld /
Manyfold API specifics, see [AGENTS.md](AGENTS.md).

## Development

```bash
npm install
npm test          # run the Vitest suite once
npm run test:watch
```

To try the extension in a real browser:

```bash
npm run dev:firefox
npm run dev:chrome
```

Each opens a separate browser profile with the extension loaded, and reloads it when
you change the code. Sign in to MakerWorld and enter your Manyfold settings once;
the profile is kept for next time. The first run downloads
[web-ext](https://github.com/mozilla/web-ext).

Watch for `[Manyfold]` log lines in the page console (scraper) or the background
console (worker). In Chrome, imports log to the `offscreen.html` view, listed on the
extension's card on `chrome://extensions` while an import runs.

## Contributing

Issues and PRs welcome — especially new site scrapers. Adding a source is mostly
writing one content script that emits the normalized `ModelData` shape; the steps
are documented in [AGENTS.md](AGENTS.md#adding-a-new-site).

## License

[MIT](LICENSE)
