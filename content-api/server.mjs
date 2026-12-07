// Standalone server for the content API. No npm packages needed for the file store.
//   node content-api/server.mjs
// Under iisnode (Plesk Node.js on Windows) the port comes from process.env.PORT (a named pipe).
// Every setting comes from the environment; see README.md "Settings".
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createContentApi } from "./src/app.mjs";
import { parseKeys } from "./src/auth.mjs";
import { storeFromEnv } from "./src/stores.mjs";
import { SitePublisher } from "./src/render.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// Optional .env next to this file (KEY=value lines), for hosts without an environment-variable screen.
const envFile = path.join(here, ".env");
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
}

const env = process.env;
const siteUrl = (env.SITE_URL || "https://vrmstructures.in").replace(/\/+$/, "");
const mount = (env.CONTENT_API_BASE || "/api/content").replace(/\/+$/, "");
const keys = parseKeys(env.CONTENT_API_KEYS);
if (!keys.length) console.warn("[content-api] CONTENT_API_KEYS is empty: only vrm_guide and the public routes will work.");

const store = await storeFromEnv(env);
const publisher = env.SITE_ROOT ? new SitePublisher(env.SITE_ROOT, siteUrl) : null;
if (!publisher) console.warn("[content-api] SITE_ROOT not set: articles are stored but no static pages are written.");
const uploadDir = env.UPLOAD_DIR || (env.SITE_ROOT ? path.join(env.SITE_ROOT, "uploads") : null);
const uploads = uploadDir ? { dir: uploadDir, urlPrefix: env.UPLOAD_URL || "/uploads" } : null;
const auditFile = env.AUDIT_LOG || (env.CONTENT_DIR ? path.join(env.CONTENT_DIR, "audit.jsonl") : null);

const api = createContentApi({ store, publisher, keys, uploads, auditFile, siteUrl });

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (url === mount || url.startsWith(`${mount}/`) || url.startsWith(`${mount}?`)) {
    req.url = url.slice(mount.length) || "/";
    return api(req, res);
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end('{"error":"Not found"}');
});

// Keep generated article pages in step with the deployed site (see SitePublisher.refresh).
if (publisher) {
  const refresh = async () => {
    try {
      const n = await publisher.refresh(await store.list("article", { status: "published" }));
      if (n) console.log(`[content-api] site shell changed: rebuilt ${n} article page(s)`);
    } catch (err) {
      console.error("[content-api] page refresh failed:", err.message);
    }
  };
  await refresh();
  setInterval(refresh, Number(env.REFRESH_SECONDS || 120) * 1000).unref();
}

const port = env.PORT || 3002;
server.listen(port, () => console.log(`[content-api] ${store.constructor.name}, listening on ${port}, mounted at ${mount}`));
