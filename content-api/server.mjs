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
import { storeFromEnv, sqlFromEnv } from "./src/stores.mjs";
import { createOAuth, SqlAdmins, NUNNARIVU_HOST } from "./src/oauth.mjs";
import { SitePublisher } from "./src/render.mjs";
import { AnalyticsStore } from "./src/analytics.mjs";
import { createInsights } from "./src/insights.mjs";
import { createSearchConsoleSlot } from "./src/gsc.mjs";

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

const store = await storeFromEnv(env);
const publisher = env.SITE_ROOT ? new SitePublisher(env.SITE_ROOT, siteUrl) : null;
if (!publisher) console.warn("[content-api] SITE_ROOT not set: articles are stored but no static pages are written.");
const uploadDir = env.UPLOAD_DIR || (env.SITE_ROOT ? path.join(env.SITE_ROOT, "uploads") : null);
const uploads = uploadDir ? { dir: uploadDir, urlPrefix: env.UPLOAD_URL || "/uploads" } : null;
const auditFile = env.AUDIT_LOG || (env.CONTENT_DIR ? path.join(env.CONTENT_DIR, "audit.jsonl") : null);

// Admin sign-in for MCP clients (src/oauth.mjs): on when the public URL, a secret and the admin
// accounts' database are all set.
let oauth = null;
const oauthSecret = env.OAUTH_SECRET || env.ADMIN_SESSION_SECRET || "";
const missing = [
  !env.CONTENT_API_URL && "CONTENT_API_URL",
  oauthSecret.length < 32 && "OAUTH_SECRET (32+ characters; ADMIN_SESSION_SECRET is used if set)",
  !env.SQL_SERVER && "SQL_SERVER and the other SQL_ variables (for dbo.AdminUsers)",
].filter(Boolean);
if (env.ADMIN_SIGN_IN === "off") {
  console.log("[content-api] admin sign-in is off (ADMIN_SIGN_IN=off)");
} else if (missing.length) {
  console.warn(`[content-api] admin sign-in is off; set ${missing.join(", ")}`);
} else {
  const { pool, sql } = await sqlFromEnv(env);
  const { default: bcrypt } = await import("bcryptjs");
  oauth = createOAuth({
    apiUrl: env.CONTENT_API_URL,
    siteUrl,
    secret: oauthSecret,
    admins: new SqlAdmins(pool, sql, bcrypt),
    role: env.ADMIN_ROLE === "writer" ? "writer" : "publisher",
    // Apps allowed to connect, by host. Default: Nunnarivu only. "*" lets any MCP client connect.
    allowedHosts: (env.OAUTH_ALLOWED_HOSTS || NUNNARIVU_HOST).split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
    directSignIn: env.DIRECT_SIGN_IN === "on",
  });
  console.log(`[content-api] admin sign-in on: MCP URL ${oauth.resource}; apps allowed: ${env.OAUTH_ALLOWED_HOSTS || NUNNARIVU_HOST}; sign-in without OAuth ${env.DIRECT_SIGN_IN === "on" ? "on" : "off"}`);
}
if (!keys.length && !oauth) console.warn("[content-api] no CONTENT_API_KEYS and no admin sign-in: only the public routes will work.");

// First-party analytics (src/analytics.mjs): stored next to the content, outside the web root.
const analyticsDir = env.ANALYTICS_DIR || (env.CONTENT_DIR ? path.join(env.CONTENT_DIR, "analytics") : null);
const analytics = analyticsDir ? new AnalyticsStore(analyticsDir, { timeZone: env.ANALYTICS_TZ || "Asia/Kolkata", retentionDays: Number(env.ANALYTICS_DAYS || 400) }) : null;
if (!analytics) console.warn("[content-api] analytics off: set CONTENT_DIR or ANALYTICS_DIR");
else setInterval(() => analytics.prune().catch(() => {}), 6 * 3600 * 1000).unref();

// Google Search Console (optional; src/gsc.mjs). A key in GSC_SERVICE_ACCOUNT_FILE, or one a publisher
// installs through the API (kept in SETTINGS_DIR, default CONTENT_DIR/settings, outside the web root).
const settingsDir = env.SETTINGS_DIR || (env.CONTENT_DIR ? path.join(env.CONTENT_DIR, "settings") : null);
const gsc = createSearchConsoleSlot({
  envFile: env.GSC_SERVICE_ACCOUNT_FILE || null,
  file: settingsDir ? path.join(settingsDir, "search-console.json") : null,
  site: env.GSC_SITE || "",
  siteUrl,
});
if (gsc.get()) console.log("[content-api] Search Console connected");
const insights = createInsights({ analytics, siteRoot: env.SITE_ROOT || null, siteUrl, gsc });

const api = createContentApi({ store, publisher, keys, oauth, uploads, auditFile, siteUrl, analytics, insights, searchConsole: gsc });

// Last line of defence: a request that fails unexpectedly gets a 500, never a stopped server.
const handle = (req, res) => api(req, res).catch((err) => {
  console.error("[content-api]", err);
  if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
  res.end('{"error":"The request could not be completed."}');
});

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (url === mount || url.startsWith(`${mount}/`) || url.startsWith(`${mount}?`)) {
    req.url = url.slice(mount.length) || "/";
    return handle(req, res);
  }
  // OAuth discovery documents live at the root of the host (RFC 8414, RFC 9728).
  if (url.startsWith("/.well-known/oauth-")) return handle(req, res);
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
