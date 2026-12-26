// Model data and a fake MakerWorld + Manyfold network, shared by the import tests.
import { vi } from "vitest";

export const MANYFOLD = "https://manyfold.example.com";
export const INSTANCE_API = "https://makerworld.com/api/v1/design-service/instance";

export const json = (body, init) => Response.json(body, init);
export const status = (code) => () => new Response("nope", { status: code });

export const file = (id, extra = {}) => ({ instanceId: id, name: `Profile ${id}`, fileExt: "3mf", downloadUrl: null, ...extra });
export const model = (overrides = {}) => ({
  title: "Benchy",
  description: "A boat",
  sourceUrl: "https://makerworld.com/en/models/123",
  creator: { name: "Ada" },
  license: "CC-BY-4.0",
  tags: ["boat"],
  coverImageUrl: null,
  files: [file(10)],
  ...overrides,
});

/** Stub global fetch. Returns the live route table and a log of requests. */
export function installNetwork() {
  // Happy-path network; tests override individual routes.
  const routes = {
    [`POST ${MANYFOLD}/oauth/token`]: () => json({ access_token: "tok", expires_in: 3600 }),
    [`GET ${MANYFOLD}/models`]: () => json({ member: [] }),
    [`GET ${MANYFOLD}/collections`]: () => json({ member: [] }),
    [`POST ${MANYFOLD}/collections`]: () => json({ "@id": "http://localhost:3214/collections/new" }),
    [`POST ${MANYFOLD}/upload`]: () => new Response(null, { status: 201, headers: { Location: "/upload/1" } }),
    [`PATCH ${MANYFOLD}/upload/1`]: () => new Response(null, { status: 204 }),
    [`POST ${MANYFOLD}/models`]: () => new Response(null, { status: 202 }),
    [`GET ${INSTANCE_API}/10/f3mf`]: () => json({ name: "ten.3mf", url: "https://cdn.example.com/10" }),
    [`GET ${INSTANCE_API}/11/f3mf`]: () => json({ name: "eleven.3mf", url: "https://cdn.example.com/11" }),
    "GET https://cdn.example.com/10": () => new Response("ten"),
    "GET https://cdn.example.com/11": () => new Response("eleven"),
    "GET https://cdn.example.com/cover.jpg": () => new Response("jpg"),
  };
  const requests = [];
  vi.stubGlobal("fetch", async (url, { method = "GET", body } = {}) => {
    const key = `${method} ${url}`;
    requests.push({ key, body });
    if (!routes[key]) throw new Error(`Unexpected request: ${key}`);
    return routes[key]();
  });
  return { routes, requests };
}
