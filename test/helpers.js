import { readFileSync } from "fs";

/** Load an extension page's real <body> into the document, minus its scripts. */
export function loadPage(path) {
  // vitest runs from the project root
  const html = readFileSync(path, "utf8");
  const body = html.match(/<body>([\s\S]*)<\/body>/)[1];
  document.body.innerHTML = body.replace(/<script[\s\S]*?<\/script>/g, "");
}

export const $ = (id) => document.getElementById(id);
