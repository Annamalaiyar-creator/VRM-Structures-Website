// HTTP routes of the content API. Paths are relative to where it is mounted (/api/content by default):
//   POST /mcp              MCP endpoint (JSON-RPC). Every request needs a bearer token: an API key, or a
//                          token from admin sign-in (src/oauth.mjs).
//   /oauth/*, /.well-known/oauth-*   admin sign-in for MCP clients, when sign-in is configured
//   GET  /public/<type>    published records of a type, for the website (no key; CORS for SITE_URL)
//   POST /collect          the site's own analytics beacon (src/analytics.mjs); only from SITE_URL
//   GET|PUT|DELETE /settings/search-console   connect Google Search Console with a service account key
//                          (publishers only; the key is never sent back)
//   GET  /health           { ok: true, store }
// Works as a plain Node request handler (server.mjs) and inside Express (app.use("/api/content", handler)).
import fs from "node:fs";
import path from "node:path";
import { TYPES } from "./model.mjs";
import { authenticate } from "./auth.mjs";
import { createMcp } from "./mcp.mjs";
import { collect } from "./analytics.mjs";

const MAX_BODY = 22 * 1024 * 1024; // a 15 MB PDF is about 20 MB as base64
const RATE = { windowMs: 60_000, max: 120 };

/** Shape a published record the way the site's pages expect it. */
export function toSite(rec) {
  const d = rec.data;
  if (rec.type === "article") {
    const date = new Date(`${d.datePublished}T00:00:00Z`);
    return {
      ...d,
      date: date.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }),
      colorFrom: "#1E3A5F",
      colorTo: "#2F6B9A",
      plainParagraphs: true,
      dateModified: rec.updatedAt.slice(0, 10),
    };
  }
  return { ...d, updatedAt: rec.updatedAt };
}

export function createContentApi({ store, publisher = null, keys = [], oauth = null, uploads = null, auditFile = null, siteUrl = "https://vrmstructures.in", analytics = null, insights = null, searchConsole = null }) {
  const audit = async (entry) => {
    if (!auditFile) return;
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry, user: entry.user?.label, role: entry.user?.role });
    await fs.promises.mkdir(path.dirname(auditFile), { recursive: true });
    await fs.promises.appendFile(auditFile, `${line}\n`);
  };
  const mcp = createMcp({ store, publisher, uploads, audit, insights });
  const site = new URL(siteUrl);
  const siteOrigins = new Set([site.origin, site.origin.replace("://", "://www."), site.origin.replace("://www.", "://")]);
  const clientIp = (req) => {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((x) => x.trim()).filter(Boolean);
    return xff.at(-1) || req.socket?.remoteAddress || "";
  };
  async function readSmall(req, max) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > max) throw Object.assign(new Error("Request body too large"), { status: 413 });
      chunks.push(c);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"); } catch { throw Object.assign(new Error("Body is not valid JSON"), { status: 400 }); }
  }
  const hits = new Map();

  const send = (res, status, body, headers = {}) => {
    const data = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, { "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
    res.end(data);
  };

  async function readBody(req) {
    if (req.body !== undefined && !(Buffer.isBuffer(req.body))) return req.body; // already parsed (Express)
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw Object.assign(new Error("Request body too large"), { status: 413 });
      chunks.push(c);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
    } catch {
      throw Object.assign(new Error("Body is not valid JSON"), { status: 400 });
    }
  }

  function limited(key) {
    const t = Date.now();
    // Forget finished windows now and then, so the table can't grow without bound.
    if (hits.size > 5000) for (const [k, v] of hits) if (t - v.start > RATE.windowMs) hits.delete(k);
    const h = hits.get(key) || { start: t, n: 0 };
    if (t - h.start > RATE.windowMs) { h.start = t; h.n = 0; }
    h.n += 1;
    hits.set(key, h);
    return h.n > RATE.max;
  }

  return async function handler(req, res) {
    try {
      let url;
      try { url = new URL(req.url, "http://local"); } catch { return send(res, 400, { error: "Bad request" }); }
      const p = url.pathname.replace(/\/+$/, "") || "/";
      if (req.method === "GET" && p === "/health") return send(res, 200, { ok: true, store: store.constructor.name });

      const pub = /^\/public\/([a-z]+)$/.exec(p);
      if (pub && (req.method === "GET" || req.method === "OPTIONS")) {
        const cors = { "Access-Control-Allow-Origin": siteUrl, Vary: "Origin" };
        if (req.method === "OPTIONS") return send(res, 204, "", { ...cors, "Access-Control-Allow-Methods": "GET" });
        if (!TYPES.includes(pub[1])) return send(res, 404, { error: "Unknown type" }, cors);
        const rows = await store.list(pub[1], { status: "published" });
        return send(res, 200, rows.map(toSite), { ...cors, "Cache-Control": "public, max-age=60" });
      }

      if (p === "/collect" && analytics) {
        const origin = req.headers.origin || (() => { try { return new URL(req.headers.referer || "").origin; } catch { return ""; } })();
        const allowed = siteOrigins.has(origin);
        const cors = allowed ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {};
        if (req.method === "OPTIONS") return send(res, 204, "", { ...cors, "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Content-Type", "Access-Control-Max-Age": "86400" });
        if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" }, { Allow: "POST" });
        if (!allowed) return send(res, 403, { error: "Only the website reports here" });
        const ip = clientIp(req);
        if (limited(`collect:${ip}`)) return send(res, 429, "", cors);
        const body = await readSmall(req, 16 * 1024);
        await collect(analytics, { body, ip, ua: String(req.headers["user-agent"] || ""), siteHost: site.hostname });
        res.writeHead(204, { "Cache-Control": "no-store", ...cors });
        return res.end();
      }

      if (oauth && (await oauth.handle(req, res, p, url))) return;

      // Every request below needs a token, the MCP handshake included, so a client that signs in with
      // OAuth gets the 401 (and the sign-in metadata URL) before anything else.
      async function signedIn() {
        const header = req.headers.authorization;
        const bearer = /^Bearer\s+(\S+)$/i.exec(header || "")?.[1] || "";
        const user = oauth && bearer.startsWith("vrmo_") ? await oauth.verifyAccess(bearer) : authenticate(header, keys);
        if (!user) {
          const challenge = oauth ? oauth.challenge(user === false ? "invalid_token" : "") : `Bearer realm="vrm-content"${user === false ? ', error="invalid_token"' : ""}`;
          const error = user === false
            ? "The token or API key is not valid, or has expired."
            : oauth ? "Sign in with your website admin account, or send Authorization: Bearer <key>." : "Send Authorization: Bearer <key>.";
          send(res, 401, { error }, { "WWW-Authenticate": challenge });
          return null;
        }
        if (limited(user.label)) {
          send(res, 429, { error: "Too many requests; wait a minute." }, { "Retry-After": "60" });
          return null;
        }
        return user;
      }

      if (p === "/settings/search-console" && searchConsole) {
        if (!["GET", "PUT", "DELETE"].includes(req.method)) return send(res, 405, { error: "Method not allowed" }, { Allow: "GET, PUT, DELETE" });
        const user = await signedIn();
        if (!user) return;
        if (user.role !== "publisher") return send(res, 403, { error: "Only a publisher can connect Search Console." });
        const noStore = { "Cache-Control": "no-store" };
        if (req.method === "GET") return send(res, 200, await searchConsole.status(), noStore);
        if (req.method === "DELETE") {
          const out = await searchConsole.remove();
          await audit({ action: "search_console_disconnect", user });
          return send(res, 200, out, noStore);
        }
        const body = await readSmall(req, 16 * 1024);
        const out = await searchConsole.install(body?.key ?? body, { site: typeof body?.site === "string" ? body.site : "" });
        await audit({ action: "search_console_connect", user, account: out.account });
        return send(res, 200, out, noStore);
      }

      if (p === "/mcp") {
        if (req.method === "GET") return send(res, 405, { error: "Use POST (this server does not stream)." }, { Allow: "POST" });
        if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" }, { Allow: "POST" });
        const user = await signedIn();
        if (!user) return;

        const body = await readBody(req);
        const batch = Array.isArray(body);
        const msgs = batch ? body : [body];
        const out = (await Promise.all(msgs.map((m) => mcp.handle(user, m)))).filter(Boolean);
        if (!out.length) return send(res, 202, "");
        return send(res, 200, batch ? out : out[0]);
      }

      return send(res, 404, { error: "Not found" });
    } catch (err) {
      if (err.status) return send(res, err.status, { error: err.message });
      console.error("[content-api]", err);
      return send(res, 500, { error: "The request could not be completed." });
    }
  };
}
