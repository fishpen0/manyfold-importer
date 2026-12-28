// Records of running imports, kept in storage.session so they outlive the
// background script. Each has its own key so concurrent imports never rewrite
// each other. Never add settings to a record: they include the OAuth secret.
const PREFIX = "import_";

export function designIdOf(url) {
  return url?.match(/^https:\/\/makerworld\.com\/.*\/models\/(\d+)/)?.[1] ?? null;
}

export async function saveImport(record) {
  await browser.storage.session.set({ [PREFIX + record.importId]: record });
}

export async function removeImport(importId) {
  await browser.storage.session.remove(PREFIX + importId);
}

export async function getImport(importId) {
  const key = PREFIX + importId;
  return (await browser.storage.session.get(key))[key] ?? null;
}

export async function listImports() {
  const items = await browser.storage.session.get(null);
  return Object.keys(items).filter((key) => key.startsWith(PREFIX)).map((key) => items[key]);
}

export async function findImport(tabId, designId) {
  if (!designId) return null;
  return (await listImports()).find((r) => r.tabId === tabId && r.designId === designId) ?? null;
}
