// HTTP routes of the content API. Paths are relative to where it is mounted (/api/content by default):
//   POST /mcp              MCP endpoint (JSON-RPC). Bearer key required for every tool except vrm_guide.
//   GET  /public/<type>    published records of a type, for the website (no key; CORS for SITE_URL)
//   GET  /health           { ok: true, store }
// Works as a plain Node request handler (server.mjs) and inside Express (app.use("/api/content", handler)).
import fs from "node:fs";
import path from "node:path";
import { TYPES } from "./model.mjs";
import { authenticate } from "./auth.mjs";
import { createMcp } from "./mcp.mjs";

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

export function createContentApi({ store, publisher = null, keys = [], uploads = null, auditFile = null, siteUrl = "https://vrmstructures.in" }) {
  const audit = async (entry) => {
    if (!auditFile) return;
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry, user: entry.user?.label, role: entry.user?.role });
    await fs.promises.mkdir(path.dirname(auditFile), { recursive: true });
    await fs.promises.appendFile(auditFile, `${line}\n`);
  };
  const mcp = createMcp({ store, publisher, uploads, audit });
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
    const h = hits.get(key) || { start: t, n: 0 };
    if (t - h.start > RATE.windowMs) { h.start = t; h.n = 0; }
    h.n += 1;
    hits.set(key, h);
    return h.n > RATE.max;
  }

  return async function handler(req, res) {
    const url = new URL(req.url, "http://local");
    const p = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (req.method === "GET" && p === "/health") return send(res, 200, { ok: true, store: store.constructor.name });

      const pub = /^\/public\/([a-z]+)$/.exec(p);
      if (pub && (req.method === "GET" || req.method === "OPTIONS")) {
        const cors = { "Access-Control-Allow-Origin": siteUrl, Vary: "Origin" };
        if (req.method === "OPTIONS") return send(res, 204, "", { ...cors, "Access-Control-Allow-Methods": "GET" });
        if (!TYPES.includes(pub[1])) return send(res, 404, { error: "Unknown type" }, cors);
        const rows = await store.list(pub[1], { status: "published" });
        return send(res, 200, rows.map(toSite), { ...cors, "Cache-Control": "public, max-age=60" });
      }

      if (p === "/mcp") {
        if (req.method === "GET") return send(res, 405, { error: "Use POST (this server does not stream)." }, { Allow: "POST" });
        if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" }, { Allow: "POST" });
        const user = authenticate(req.headers.authorization, keys);
        const challenge = { "WWW-Authenticate": 'Bearer realm="vrm-content"' };
        if (user === false) return send(res, 401, { error: "Invalid API key." }, { ...challenge, "WWW-Authenticate": 'Bearer realm="vrm-content", error="invalid_token"' });
        if (limited(user?.label || req.socket?.remoteAddress || "anon")) return send(res, 429, { error: "Too many requests; wait a minute." }, { "Retry-After": "60" });

        const body = await readBody(req);
        const batch = Array.isArray(body);
        const msgs = batch ? body : [body];
        // Write and read tools need a key: answer 401 before dispatch, so MCP clients ask for one.
        if (!user && msgs.some((m) => m && !mcp.isPublic(m))) {
          return send(res, 401, { error: "This tool needs an API key: send Authorization: Bearer <key>." }, challenge);
        }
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
