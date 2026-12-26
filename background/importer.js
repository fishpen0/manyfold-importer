import { ManyfoldAPI } from "./manyfold-api.js";
import { downloadFile } from "./file-downloader.js";
import { manyfoldUrl, shouldUseCollection } from "./utils.js";

// Runs one import and resolves to its final state; never rejects.
// Must stay free of browser.* because Chrome runs it in an offscreen page.
export async function runImport({ modelData, settings, onProgress }) {
  try {
    return await importModelData(modelData, settings, onProgress);
  } catch (e) {
    return failed(e.message);
  }
}

const failed = (error) => ({ status: "error", error });

async function importModelData(modelData, settings, onProgress) {
  const api = new ManyfoldAPI(settings.manyfoldUrl, settings.oauthClientId, settings.oauthClientSecret);

  onProgress("Authenticating…");
  try {
    await api.authenticate();
  } catch (e) {
    return failed(`Authentication failed: ${e.message}`);
  }

  const useCollection = shouldUseCollection(modelData.files.length, settings);

  if (useCollection) {
    return importCollection(api, modelData, settings, onProgress);
  }

  // --- Single-model mode ---
  onProgress("Resolving download URLs…");

  const resolvedFiles = [];
  for (const file of modelData.files) {
    try {
      resolvedFiles.push(await resolveDownloadUrl(file));
    } catch (e) {
      return failed(e.message);
    }
  }

  onProgress("Downloading files…");

  const downloadedFiles = [];
  for (const file of resolvedFiles) {
    try {
      const blob = await downloadFile(file.downloadUrl, file.name);
      downloadedFiles.push({ ...file, blob });
    } catch (e) {
      console.warn(`[Manyfold] Failed to download ${file.name}:`, e.message);
    }
  }

  if (downloadedFiles.length === 0) {
    return failed("No files could be downloaded.");
  }

  onProgress("Creating model…");

  // Best-effort duplicate check by title (skipped when user explicitly chooses "Import Anyway")
  if (!modelData._skipDuplicateCheck) {
    try {
      const existing = await api.findModelByTitle(modelData.title);
      if (existing) {
        return {
          status: "duplicate",
          existingUrl: manyfoldUrl(existing["@id"], settings.manyfoldUrl),
          modelData,
        };
      }
    } catch (e) {
      console.warn("[Manyfold] Duplicate check failed:", e.message);
    }
  }

  return importSingleModel(api, modelData, downloadedFiles, settings, onProgress);
}

async function importCollection(api, modelData, settings, onProgress) {
  onProgress("Creating collection…");

  let collectionId;
  try {
    const existing = await api.findCollectionByName(modelData.title);
    if (existing) {
      collectionId = existing["@id"];
    } else {
      collectionId = await api.createCollection({
        name: modelData.title,
        caption: modelData.creator?.name ? `by ${modelData.creator.name}` : null,
        description: [
          modelData.description,
          modelData.sourceUrl ? `Source: ${modelData.sourceUrl}` : null,
        ].filter(Boolean).join("\n\n"),
        parentId: settings.defaultCollectionId || null,
      });
    }
  } catch (e) {
    return failed(`Could not create collection: ${e.message}`);
  }

  const files = modelData.files;
  let imported = 0;
  let failedCount = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    onProgress(`Uploading profile ${i + 1} of ${files.length}…`);

    try {
      let resolvedFile;
      try {
        resolvedFile = await resolveDownloadUrl(file);
      } catch (e) {
        if (e.hard) return failed(e.message);
        throw e;
      }

      const modelBlob = await downloadFile(resolvedFile.downloadUrl, resolvedFile.name);
      const allFiles = [{ ...resolvedFile, blob: modelBlob }];

      const coverUrl = file.instanceCoverUrl;
      if (coverUrl) {
        try {
          const imgBlob = await downloadFile(coverUrl, "cover.jpg");
          allFiles.push({ name: "cover.jpg", blob: imgBlob });
        } catch (e) {
          console.warn("[Manyfold] Cover download failed:", e.message);
        }
      }

      const modelName = file.name; // profile title (inst.title), not the 3MF filename

      const descParts = [file.instanceDescription];
      if (file.contributor?.name) descParts.push(`Profile by ${file.contributor.name}`);

      await api.importModel(
        {
          title: modelName,
          description: descParts.filter(Boolean).join("\n\n"),
          sourceUrl: modelData.sourceUrl,
          license: modelData.license,
          tags: modelData.tags,
          collectionId,
        },
        allFiles
      );

      imported++;
    } catch (e) {
      console.warn(`[Manyfold] Failed to import profile "${file.name}":`, e.message);
      failedCount++;
    }

    if (i < files.length - 1) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  if (imported === 0) {
    return failed("No profiles could be imported into the collection.");
  }

  const collectionUrl = manyfoldUrl(collectionId, settings.manyfoldUrl);
  return failedCount > 0
    ? { status: "partial", imported, total: files.length, failed: failedCount, collectionUrl }
    : { status: "done", modelUrl: collectionUrl };
}

async function importSingleModel(api, modelData, downloadedFiles, settings, onProgress) {
  // Collect all files including cover image before TUS-uploading
  const allFiles = [...downloadedFiles];
  if (modelData.coverImageUrl) {
    try {
      const imgBlob = await downloadFile(modelData.coverImageUrl, "cover.jpg");
      allFiles.push({ name: "cover.jpg", blob: imgBlob });
    } catch (e) {
      console.warn("[Manyfold] Cover image download failed:", e.message);
    }
  }

  onProgress(`Uploading ${allFiles.length} file(s)…`);

  try {
    await api.importModel(
      {
        title: modelData.title,
        description: modelData.description,
        sourceUrl: modelData.sourceUrl,
        license: modelData.license,
        tags: modelData.tags,
        collectionId: settings.defaultCollectionId || null,
      },
      allFiles
    );
  } catch (e) {
    return failed(`Import failed: ${e.message}`);
  }

  // POST /models returns 202 Accepted with no body — link to models list
  return { status: "done", modelUrl: `${settings.manyfoldUrl}/models` };
}

// Fetches a presigned download URL from a single MakerWorld instance endpoint.
// Returns { name, url } on success, or null on 404 (so the caller can try the
// other endpoint). Throws with `hard: true` for errors that should abort the
// whole upload (rate-limit, CAPTCHA).
async function fetchInstanceUrl(instanceId, endpoint, fileName) {
  let res;
  try {
    res = await fetch(
      `https://makerworld.com/api/v1/design-service/instance/${instanceId}/${endpoint}`,
      { credentials: "include", headers: { Accept: "application/json" } }
    );
  } catch (e) {
    throw Object.assign(new Error(`Network error fetching download URL: ${e.message}`), { hard: false });
  }
  if (res.status === 429) {
    throw Object.assign(
      new Error("MakerWorld rate-limited the request. Wait a moment and retry."),
      { hard: true }
    );
  }
  if (res.status === 418) {
    throw Object.assign(
      new Error("MakerWorld is showing a CAPTCHA. Go to the MakerWorld tab, complete it, then retry."),
      { hard: true }
    );
  }
  // 404 means this format isn't available for the instance — let the caller fall back.
  if (res.status === 404) return null;
  if (!res.ok) {
    throw Object.assign(
      new Error(`Could not get download URL for "${fileName}" (HTTP ${res.status}). Make sure you are logged in to MakerWorld.`),
      { hard: false }
    );
  }
  const { name, url } = await res.json();
  return url ? { name, url } : null;
}

// Resolves a single file's presigned download URL from MakerWorld.
// The per-instance download is a print profile that MakerWorld may only serve in
// one format: a model whose source files are STL can still only be downloadable as
// a sliced 3MF (and vice-versa). We try the format the scraper guessed first, then
// fall back to the other so a wrong guess doesn't 404 the whole import.
// Attaches `hard: true` to errors that should abort the entire upload (rate-limit, CAPTCHA).
async function resolveDownloadUrl(file) {
  if (file.downloadUrl) return { ...file };
  const endpoints = file.fileExt === "3mf" ? ["f3mf", "stl"] : ["stl", "f3mf"];

  for (const endpoint of endpoints) {
    const result = await fetchInstanceUrl(file.instanceId, endpoint, file.name);
    if (result) {
      return { ...file, name: result.name || file.name, downloadUrl: result.url };
    }
  }

  throw Object.assign(
    new Error(`No downloadable file found for "${file.name}". Make sure you are logged in to MakerWorld.`),
    { hard: false }
  );
}
