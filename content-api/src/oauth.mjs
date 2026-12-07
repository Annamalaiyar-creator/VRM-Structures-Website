// Sign-in for MCP clients (claude.ai, ChatGPT, Claude Desktop, Cursor, VS Code...) with the website's
// existing admin accounts: the dbo.AdminUsers table that server.js signs admins in with (email +
// bcrypt password). Any admin can connect an assistant by pasting the MCP URL; the assistant opens
// a sign-in page here, the admin signs in, and the assistant gets a token that acts as that admin.
//
// Standards: OAuth 2.1 authorization code + PKCE (S256), refresh tokens, Client ID Metadata Documents
// (src/cimd.mjs; how Nunnarivu and newer clients identify themselves) and dynamic client registration
// (RFC 7591), authorization server metadata (RFC 8414), protected resource metadata (RFC 9728),
// resource indicators (RFC 8707) and the iss response parameter (RFC 9207), as the MCP
// authorization spec asks.
//
// Which apps may connect: only those whose client id and return addresses are on allowedHosts
// (OAUTH_ALLOWED_HOSTS). The default is Nunnarivu alone (nunna.cyberfreezedev.com); "*" allows any app.
//
// Without OAuth (off unless DIRECT_SIGN_IN=on): POST <base>/auth/token signs an admin in with email
// and password and returns the same tokens, and refreshes them (send refresh_token) whenever the
// caller wants. scripts/token.mjs wraps it for clients that can only send a fixed header.
//
// Nothing is stored. Client ids, codes and tokens are sealed with AES-256-GCM under a key derived
// from OAUTH_SECRET, so the API needs no table or folder for them and works across processes.
// Revocation: each token carries a fingerprint of the admin's password hash, checked on every
// request and refresh. Changing an admin's password (or deleting the admin) disconnects every
// assistant that admin connected. Changing OAUTH_SECRET disconnects everyone.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fetchClientDocument } from "./cimd.mjs";

const ACCESS_TTL = 60 * 60; // seconds
const REFRESH_TTL = 30 * 24 * 60 * 60;
const CODE_TTL = 120;
const SCOPE = "content";
const LOGIN_LIMIT = { windowMs: 15 * 60_000, perEmail: 8, perIp: 30 };

const sha256 = (s) => createHash("sha256").update(String(s)).digest();
const b64url = (b) => Buffer.from(b).toString("base64url");
const nowSec = () => Math.floor(Date.now() / 1000);

/** Seals JSON into an opaque, tamper-proof, unreadable string, and opens it again. */
export function sealer(secret) {
  if (!secret || String(secret).length < 32) throw new Error("OAUTH_SECRET must be at least 32 characters");
  const key = sha256(`vrm-content-oauth|${secret}`);
  return {
    seal(obj) {
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
      return b64url(Buffer.concat([iv, c.getAuthTag(), ct]));
    },
    open(token) {
      try {
        const b = Buffer.from(String(token), "base64url");
        if (b.length < 29) return null;
        const d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(12, 28));
        return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
      } catch {
        return null;
      }
    },
    mac: (s) => createHmac("sha256", key).update(String(s)).digest("base64url"),
  };
}

/** Admin accounts from dbo.AdminUsers (the same table and bcrypt hashes server.js uses). */
export class SqlAdmins {
  constructor(pool, sql, bcrypt) {
    this.pool = pool;
    this.sql = sql;
    this.bcrypt = bcrypt;
    this.dummy = null;
  }

  static stamp(passwordHash) {
    return sha256(`stamp|${passwordHash}`).toString("base64url").slice(0, 16);
  }

  #toAdmin(row) {
    return { id: row.AdminId, email: row.Email, name: row.DisplayName, stamp: SqlAdmins.stamp(row.PasswordHash) };
  }

  async verify(email, password) {
    const r = await this.pool.request()
      .input("email", this.sql.NVarChar(254), email)
      .query("SELECT AdminId, Email, DisplayName, PasswordHash FROM dbo.AdminUsers WHERE Email = @email");
    const row = r.recordset[0];
    if (!row) {
      // Same work as a real check, so the response time does not reveal which emails are admins.
      this.dummy ||= await this.bcrypt.hash("not-a-password", 12);
      await this.bcrypt.compare(password, this.dummy);
      return null;
    }
    return (await this.bcrypt.compare(password, row.PasswordHash)) ? this.#toAdmin(row) : null;
  }

  async find(id) {
    const r = await this.pool.request()
      .input("id", this.sql.Int, id)
      .query("SELECT AdminId, Email, DisplayName, PasswordHash FROM dbo.AdminUsers WHERE AdminId = @id");
    return r.recordset[0] ? this.#toAdmin(r.recordset[0]) : null;
  }
}

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;
const BLOCKED_SCHEMES = ["javascript:", "data:", "file:", "vbscript:", "about:", "blob:", "ftp:", "ws:", "wss:"];

/** A redirect URI a client may register: https, loopback http (desktop apps), or an app's own scheme. */
function allowedRedirect(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash || uri.length > 500) return false;
  if (u.protocol === "https:") return true;
  if (u.protocol === "http:") return LOOPBACK.test(uri);
  return !BLOCKED_SCHEMES.includes(u.protocol);
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 section 7.3). */
function sameRedirect(registered, given) {
  if (registered === given) return true;
  if (!LOOPBACK.test(registered) || !LOOPBACK.test(given)) return false;
  const a = new URL(registered);
  const b = new URL(given);
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

/** Where a redirect goes, in words an admin can check: "claude.ai", "this computer", "cursor". */
function redirectLabel(uri) {
  const u = new URL(uri);
  if (LOOPBACK.test(uri)) return "an app on this computer";
  if (u.protocol === "https:") return u.hostname;
  return `the ${u.protocol.replace(":", "")} app`;
}

export const NUNNARIVU_HOST = "nunna.cyberfreezedev.com";

export function createOAuth({ apiUrl, siteUrl = "https://vrmstructures.in", secret, admins, role = "publisher", log = console, adminCacheMs = 60_000, fetchDocument = fetchClientDocument, allowedHosts = [NUNNARIVU_HOST], directSignIn = false }) {
  const anyApp = allowedHosts.includes("*");
  const hostAllowed = (uri) => {
    if (anyApp) return true;
    try {
      const u = new URL(uri);
      return u.protocol === "https:" && allowedHosts.includes(u.hostname.toLowerCase());
    } catch { return false; }
  };
  /** An app may connect only if its id (when a URL) and every return address are on the allowed hosts. */
  const appAllowed = (client) => client.r.every(hostAllowed) && (!client.id.startsWith("https://") || hostAllowed(client.id));
  const api = new URL(apiUrl.replace(/\/+$/, ""));
  const origin = api.origin;
  const base = api.pathname.replace(/\/+$/, "");
  const issuer = origin;
  const resource = `${origin}${base}/mcp`;
  const metadataUrl = `${origin}/.well-known/oauth-protected-resource${base}/mcp`;
  const box = sealer(secret);
  const usedCodes = new Map(); // code id -> expiry: a code works once (per process; codes live 2 minutes)
  const failures = new Map(); // "email:x" / "ip:x" -> { start, n }
  const adminCache = new Map(); // admin id -> { at, admin }
  const docCache = new Map(); // client id URL -> { at, client }

  const endpoints = {
    authorization_endpoint: `${origin}${base}/oauth/authorize`,
    token_endpoint: `${origin}${base}/oauth/token`,
    registration_endpoint: `${origin}${base}/oauth/register`,
  };

  async function currentAdmin(id) {
    const hit = adminCache.get(id);
    if (hit && Date.now() - hit.at < adminCacheMs) return hit.admin;
    const admin = await admins.find(id);
    adminCache.set(id, { at: Date.now(), admin });
    return admin;
  }

  const userOf = (admin, clientName) => ({ label: admin.email, role, name: admin.name, via: "oauth", client: clientName });

  /** Access token -> user, or false. */
  async function verifyAccess(token) {
    if (!token.startsWith("vrmo_")) return false;
    const t = box.open(token.slice(5));
    if (!t || t.t !== "at" || t.exp < nowSec() || t.aud !== resource) return false;
    const admin = await currentAdmin(t.sub);
    if (!admin || admin.stamp !== t.st) return false;
    return userOf(admin, t.cn);
  }

  function issueTokens(admin, client) {
    const iat = nowSec();
    return {
      access_token: `vrmo_${box.seal({ t: "at", sub: admin.id, st: admin.stamp, aud: resource, cid: client.id, cn: client.n, exp: iat + ACCESS_TTL })}`,
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      refresh_token: `vrmr_${box.seal({ t: "rt", sub: admin.id, st: admin.stamp, aud: resource, cid: client.id, exp: iat + REFRESH_TTL })}`,
      scope: SCOPE,
    };
  }

  /** A registered client (sealed id), or a client whose id is the URL of its metadata document. */
  async function resolveClient(clientId) {
    if (typeof clientId !== "string") return null;
    if (clientId.startsWith("vrmc_")) {
      const c = box.open(clientId.slice(5));
      return c && c.t === "client" && appAllowed({ ...c, id: clientId }) ? { ...c, id: clientId } : null;
    }
    if (!clientId.startsWith("https://") || clientId.length > 500 || !hostAllowed(clientId)) return null;
    const hit = docCache.get(clientId);
    if (hit && Date.now() - hit.at < (hit.client ? 10 * 60_000 : 60_000)) return hit.client;
    let client = null;
    try {
      const doc = await fetchDocument(clientId);
      const uris = Array.isArray(doc?.redirect_uris) ? doc.redirect_uris.map(String) : [];
      const method = doc?.token_endpoint_auth_method ?? "none";
      if (doc?.client_id === clientId && uris.length && uris.length <= 10 && uris.every(allowedRedirect) && uris.every(hostAllowed) && method === "none") {
        const n = String(doc.client_name || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
        client = { t: "client", id: clientId, n, r: uris, m: "none", doc: true };
      } else {
        log.error?.(`[content-api] client id document ${clientId} is not usable (client_id, redirect_uris or auth method)`);
      }
    } catch (err) {
      log.error?.(`[content-api] client id document ${clientId}: ${err.message}`);
    }
    if (docCache.size > 500) docCache.clear();
    docCache.set(clientId, { at: Date.now(), client });
    return client;
  }

  // ---------- login attempt limits ----------
  function blocked(keys) {
    const t = Date.now();
    return keys.some(([k, max]) => {
      const f = failures.get(k);
      return f && t - f.start < LOGIN_LIMIT.windowMs && f.n >= max;
    });
  }
  function fail(keys) {
    const t = Date.now();
    for (const [k] of keys) {
      const f = failures.get(k);
      if (!f || t - f.start >= LOGIN_LIMIT.windowMs) failures.set(k, { start: t, n: 1 });
      else f.n += 1;
    }
    if (failures.size > 10_000) failures.clear();
  }

  // ---------- pages ----------
  const can = role === "publisher"
    ? ["Write and edit articles, products and downloads", "Publish them on the website and take them down again", "Upload images and PDF files"]
    : ["Write and edit articles, products and downloads, and send them for review", "Upload images and PDF files"];

  function page({ title, body, status = 200 }) {
    const html = `<!doctype html>
<html lang="en-IN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)} · VRM Structures</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Montserrat:wght@400;600;700&display=swap">
<style>
  :root { --gutter: max(24px, calc((100vw - 980px) / 2 + 24px)); --navy: #1b3667; --navy-dark: #10244a; --ink: #14284b; --muted: #45526a; --line: #d5dbe5; --orange: #f39c12; --error: #b3261e; }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body { margin: 0; font-family: Montserrat, system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--ink); background: #fff; font-size: 16px; line-height: 1.55; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px var(--gutter); border-bottom: 3px solid var(--orange); }
  header img { display: block; height: 34px; width: auto; }
  header span { font-size: 13px; font-weight: 600; color: var(--muted); letter-spacing: .02em; }
  main { max-width: calc(432px + var(--gutter)); padding: 40px 24px 56px var(--gutter); }
  h1 { font-size: 26px; line-height: 1.25; font-weight: 700; margin: 0 0 12px; letter-spacing: -.01em; }
  p { margin: 0 0 16px; }
  .lead { color: var(--muted); }
  .scope { margin: 0 0 28px; padding: 0 0 0 16px; border-left: 3px solid var(--navy); }
  .scope h2 { font-size: 14px; font-weight: 700; margin: 0 0 6px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  .scope ul { margin: 0; padding-left: 18px; }
  .scope li { margin: 2px 0; }
  .scope .not { margin: 8px 0 0; color: var(--muted); font-size: 15px; }
  label { display: block; font-weight: 600; font-size: 15px; margin: 0 0 6px; }
  input[type=email], input[type=password] { width: 100%; min-height: 48px; padding: 10px 12px; font: inherit; color: var(--ink); border: 1.5px solid #76839a; border-radius: 4px; background: #fff; margin: 0 0 18px; }
  input:focus-visible { outline: 2px solid var(--navy); outline-offset: 2px; border-color: var(--navy); }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; margin-top: 6px; }
  button { font: inherit; font-weight: 600; min-height: 48px; cursor: pointer; }
  .primary { background: var(--navy); color: #fff; border: 0; border-radius: 4px; padding: 0 22px; }
  .primary:hover { background: var(--navy-dark); }
  .primary:disabled { opacity: .7; cursor: progress; }
  .secondary { background: none; border: 0; color: var(--navy); text-decoration: underline; text-underline-offset: 3px; padding: 0 4px; }
  button:focus-visible, a:focus-visible { outline: 2px solid var(--navy); outline-offset: 2px; }
  .lead b { color: var(--ink); }
  .home { display: inline-flex; align-items: center; min-height: 44px; color: var(--navy); font-weight: 600; text-underline-offset: 3px; }
  .error { color: var(--error); background: #fdf1f0; border-left: 3px solid var(--error); padding: 10px 14px; margin: 0 0 20px; font-weight: 600; }
  .fine { margin-top: 32px; padding-top: 16px; border-top: 1px solid var(--line); font-size: 14px; color: var(--muted); }
  @media (max-width: 520px) { :root { --gutter: 16px; } header { padding-block: 12px; } header span { display: none; } main { padding: 28px 16px 48px; } h1 { font-size: 23px; } .primary { width: 100%; } .actions { flex-direction: column; align-items: stretch; } .secondary { min-height: 44px; } }
</style>
</head>
<body>
<header><img src="${esc(siteUrl)}/vrm-logo.png" alt="VRM Structures" width="170" height="34"><span>Website content</span></header>
<main>
${body}
</main>
</body>
</html>`;
    return { status, html };
  }

  function errorPage(message) {
    return page({
      title: "Connection link not valid",
      status: 400,
      body: `<h1>This connection link isn't valid</h1>
<p class="lead">${esc(message)}</p>
<p>Don't enter your password on any page you reached this way. Start the connection again from your assistant; if this page appears again, tell the person who manages your website.</p>
<p style="margin-top:-4px"><a class="home" href="${esc(siteUrl)}/">Go to vrmstructures.in</a></p>`,
    });
  }

  function loginPage(params, client, { error = "", email = "" } = {}) {
    const name = client.n || "An app";
    const back = redirectLabel(params.redirect_uri);
    const hidden = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"]
      .filter((k) => params[k] !== undefined)
      .map((k) => `<input type="hidden" name="${k}" value="${esc(params[k])}">`).join("\n");
    return page({
      title: "Connect an assistant",
      status: error ? 401 : 200,
      body: `<h1>Connect an assistant to vrmstructures.in</h1>
<p class="lead"><b>${esc(name)}</b> wants to make changes to the website in your name. Sign in with your website admin account to allow it.</p>
<p class="lead">After you sign in, you go back to <b>${esc(back)}</b>. If that isn't where you started, cancel.</p>
<div class="scope">
<h2>It will be able to</h2>
<ul>${can.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>
<p class="not">It can't see enquiries, quotes, job applications or your password.</p>
</div>
${error ? `<p class="error" id="signin-error" role="alert">${esc(error)}</p>` : ""}
<form id="signin" method="post" action="${esc(endpoints.authorization_endpoint)}">
${hidden}
<label for="email">Admin email</label>
<input id="email" name="email" type="email" autocomplete="username" required value="${esc(email)}">
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password" required${error ? ' autofocus aria-invalid="true" aria-describedby="signin-error"' : ""}>
<div class="actions">
<button class="primary" type="submit" name="decision" value="allow">Sign in and connect</button>
<button class="secondary" type="submit" name="decision" value="deny" formnovalidate>Cancel</button>
</div>
</form>
<p class="fine">The connection ends by itself if it isn't used for 30 days. To end it sooner, remove the connector in your assistant's settings, or change your admin password to disconnect every assistant at once.</p>
<script>
(function () {
  var f = document.getElementById("signin"), ok = f.querySelector(".primary"), no = f.querySelector(".secondary");
  f.addEventListener("submit", function (e) {
    if (e.submitter !== ok) return;
    var d = document.createElement("input"); d.type = "hidden"; d.name = "decision"; d.value = "allow"; f.appendChild(d);
    ok.disabled = true; no.disabled = true; ok.textContent = "Signing in…";
  });
  window.addEventListener("pageshow", function (e) {
    if (!e.persisted) return;
    ok.disabled = false; no.disabled = false; ok.textContent = "Sign in and connect";
    var d = f.querySelector("input[type=hidden][name=decision]"); if (d) d.remove();
  });
})();
</script>`,
    });
  }

  // ---------- HTTP ----------
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
  const pageHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; img-src ${new URL(siteUrl).origin}; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'`,
  };

  function json(res, status, body, headers = {}, withCors = true) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...(withCors ? cors : {}), ...headers });
    res.end(JSON.stringify(body));
  }
  function html(res, { status, html: body }) {
    res.writeHead(status, pageHeaders);
    res.end(body);
  }
  function redirect(res, uri, params) {
    const u = new URL(uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.searchParams.set(k, v);
    res.writeHead(302, { Location: u.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    res.end();
  }

  async function readForm(req) {
    if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) return req.body; // Express parsed it
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) throw Object.assign(new Error("Request body too large"), { status: 413 });
      chunks.push(c);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (/json/i.test(req.headers["content-type"] || "")) {
      try { return JSON.parse(raw || "{}"); } catch { throw Object.assign(new Error("Body is not valid JSON"), { status: 400 }); }
    }
    return Object.fromEntries(new URLSearchParams(raw));
  }

  const clientIp = (req) => {
    // Under iisnode with enableXFF the real address is the last entry IIS appended.
    const xff = String(req.headers["x-forwarded-for"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    return xff.at(-1) || req.socket?.remoteAddress || "unknown";
  };

  function resourceOk(r) {
    if (r === undefined || r === "") return true;
    const clean = String(r).replace(/\/+$/, "");
    return [resource, `${origin}${base}`, origin].includes(clean);
  }

  /** Checks an authorization request; returns { client } or { page } (never redirect) or { redirectError }. */
  async function checkAuthorize(q) {
    const client = await resolveClient(q.client_id);
    if (!client) return { page: errorPage(anyApp ? "We don't recognise the app that sent you here." : "This app isn't one of the apps allowed to connect to vrmstructures.in.") };
    if (typeof q.redirect_uri !== "string" || !client.r.some((r) => sameRedirect(r, q.redirect_uri))) {
      return { page: errorPage("This link doesn't go back to the app that started it.") };
    }
    const back = (error, error_description) => ({ redirectError: { error, error_description, state: q.state, iss: issuer } });
    if (q.response_type !== "code") return back("unsupported_response_type", "response_type must be code");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request", "PKCE with S256 is required");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge)) return back("invalid_request", "code_challenge is not valid");
    if (!resourceOk(q.resource)) return back("invalid_target", `resource must be ${resource}`);
    return { client };
  }

  async function authorize(req, res, url) {
    const q = req.method === "POST" ? await readForm(req) : Object.fromEntries(url.searchParams);
    const checked = await checkAuthorize(q);
    if (checked.page) return html(res, checked.page);
    if (checked.redirectError) return redirect(res, q.redirect_uri, checked.redirectError);
    const { client } = checked;
    if (req.method === "GET") return html(res, loginPage(q, client));

    if (q.decision !== "allow") {
      return redirect(res, q.redirect_uri, { error: "access_denied", error_description: "The admin cancelled the connection", state: q.state, iss: issuer });
    }
    const email = String(q.email || "").trim().toLowerCase().slice(0, 254);
    const password = String(q.password || "");
    const limits = [[`ip:${clientIp(req)}`, LOGIN_LIMIT.perIp], [`email:${email}`, LOGIN_LIMIT.perEmail]];
    if (blocked(limits)) {
      return html(res, loginPage(q, client, { email, error: "Too many sign-in attempts. Wait 15 minutes and try again." }));
    }
    if (!email || !password || password.length > 200) {
      return html(res, loginPage(q, client, { email, error: "Enter your admin email and password." }));
    }
    let admin = null;
    try {
      admin = await admins.verify(email, password);
    } catch (err) {
      log.error("[content-api] admin sign-in check failed:", err.message);
      return html(res, { ...loginPage(q, client, { email, error: "Sign-in is unavailable right now. Try again in a few minutes." }), status: 503 });
    }
    if (!admin) {
      fail(limits);
      return html(res, loginPage(q, client, { email, error: "That email and password don't match an admin account." }));
    }
    const code = box.seal({
      t: "code", jti: b64url(randomBytes(12)), sub: admin.id, st: admin.stamp, cid: client.id,
      ru: q.redirect_uri, cc: q.code_challenge, exp: nowSec() + CODE_TTL,
    });
    log.log?.(`[content-api] ${admin.email} connected ${client.n || "an assistant"}`);
    return redirect(res, q.redirect_uri, { code: `vrmk_${code}`, state: q.state, iss: issuer });
  }

  async function clientAuth(req, body) {
    let id = body.client_id;
    let secretGiven = body.client_secret;
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || "");
    if (basic) {
      const [u, p] = Buffer.from(basic[1], "base64").toString("utf8").split(":");
      id = decodeURIComponent(u || "");
      secretGiven = decodeURIComponent(p || "");
    }
    const client = await resolveClient(id);
    if (!client) return null;
    if (client.m !== "none") {
      const want = Buffer.from(box.mac(`secret|${client.id}`));
      const got = Buffer.from(String(secretGiven || ""));
      if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    }
    return client;
  }

  async function token(req, res) {
    const body = await readForm(req);
    const client = await clientAuth(req, body);
    if (!client) return json(res, 401, { error: "invalid_client", error_description: "Unknown client or wrong client secret" });
    const bad = (d) => json(res, 400, { error: "invalid_grant", error_description: d });

    if (body.grant_type === "authorization_code") {
      const raw = String(body.code || "");
      const c = raw.startsWith("vrmk_") ? box.open(raw.slice(5)) : null;
      if (!c || c.t !== "code" || c.exp < nowSec()) return bad("The code is not valid or has expired");
      if (c.cid !== client.id) return bad("The code was issued to another client");
      if (body.redirect_uri !== undefined && body.redirect_uri !== c.ru) return bad("redirect_uri does not match");
      const verifier = String(body.code_verifier || "");
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || b64url(sha256(verifier)) !== c.cc) return bad("code_verifier does not match");
      if (body.resource && !resourceOk(body.resource)) return json(res, 400, { error: "invalid_target" });
      for (const [k, exp] of usedCodes) if (exp < nowSec()) usedCodes.delete(k);
      if (usedCodes.has(c.jti)) return bad("The code was already used");
      usedCodes.set(c.jti, c.exp);
      const admin = await admins.find(c.sub);
      if (!admin || admin.stamp !== c.st) return bad("The admin account changed; sign in again");
      return json(res, 200, issueTokens(admin, client));
    }

    if (body.grant_type === "refresh_token") {
      const raw = String(body.refresh_token || "");
      const r = raw.startsWith("vrmr_") ? box.open(raw.slice(5)) : null;
      if (!r || r.t !== "rt" || r.exp < nowSec() || r.cid !== client.id) return bad("The refresh token is not valid or has expired");
      const admin = await admins.find(r.sub);
      adminCache.delete(r.sub);
      if (!admin || admin.stamp !== r.st) return bad("The admin's password changed or the account was removed; sign in again");
      return json(res, 200, issueTokens(admin, client));
    }

    return json(res, 400, { error: "unsupported_grant_type" });
  }

  /**
   * Sign-in without OAuth, for scripts and clients that can only send a fixed header:
   *   { email, password }   -> tokens (same limits as the sign-in page)
   *   { refresh_token }     -> fresh tokens, at any time, not only after the access token expired
   * No CORS: web pages cannot call it.
   */
  async function direct(req, res) {
    const body = await readForm(req);
    const send = (status, b) => json(res, status, b, {}, false);
    const client = { id: "direct", n: "Direct sign-in" };
    if (body.refresh_token) {
      const raw = String(body.refresh_token);
      const r = raw.startsWith("vrmr_") ? box.open(raw.slice(5)) : null;
      if (!r || r.t !== "rt" || r.exp < nowSec() || r.cid !== "direct") return send(400, { error: "invalid_grant", error_description: "The refresh token is not valid or has expired; sign in again" });
      adminCache.delete(r.sub);
      const admin = await admins.find(r.sub);
      if (!admin || admin.stamp !== r.st) return send(400, { error: "invalid_grant", error_description: "The admin's password changed or the account was removed; sign in again" });
      return send(200, issueTokens(admin, client));
    }
    const email = String(body.email || "").trim().toLowerCase().slice(0, 254);
    const password = String(body.password || "");
    const limits = [[`ip:${clientIp(req)}`, LOGIN_LIMIT.perIp], [`email:${email}`, LOGIN_LIMIT.perEmail]];
    if (blocked(limits)) return send(429, { error: "too_many_attempts", error_description: "Too many sign-in attempts. Wait 15 minutes and try again." });
    if (!email || !password || password.length > 200) return send(400, { error: "invalid_request", error_description: "Send email and password, or refresh_token" });
    let admin;
    try {
      admin = await admins.verify(email, password);
    } catch (err) {
      log.error("[content-api] admin sign-in check failed:", err.message);
      return send(503, { error: "temporarily_unavailable" });
    }
    if (!admin) {
      fail(limits);
      return send(401, { error: "invalid_grant", error_description: "That email and password don't match an admin account" });
    }
    log.log?.(`[content-api] ${admin.email} signed in directly`);
    return send(200, issueTokens(admin, client));
  }

  async function register(req, res) {
    const body = await readForm(req);
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every(allowedRedirect)) {
      return json(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris must be https, loopback http, or an app scheme, without a fragment" });
    }
    if (!uris.every(hostAllowed)) {
      return json(res, 400, { error: "invalid_client_metadata", error_description: "Only approved apps can connect to this site" });
    }
    const method = ["none", "client_secret_post", "client_secret_basic"].includes(body.token_endpoint_auth_method)
      ? body.token_endpoint_auth_method
      : "none";
    const n = String(body.client_name || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
    const issuedAt = nowSec();
    const clientId = `vrmc_${box.seal({ t: "client", n, r: uris, m: method, iat: issuedAt })}`;
    return json(res, 201, {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      ...(method === "none" ? {} : { client_secret: box.mac(`secret|${clientId}`), client_secret_expires_at: 0 }),
      client_name: n || undefined,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      scope: SCOPE,
    });
  }

  const asMetadata = {
    issuer,
    ...endpoints,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
    service_documentation: `${siteUrl}/`,
  };
  const prMetadata = {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "VRM Structures website content",
  };

  /** Handles an OAuth route. `p` is the path with the API's mount removed (or a root /.well-known path). */
  async function handle(req, res, p, url) {
    const known = p.startsWith("/.well-known/oauth-") || p.startsWith("/oauth/") || p === "/auth/token";
    if (!known) return false;
    if (req.method === "OPTIONS") {
      res.writeHead(204, p === "/auth/token" ? {} : { ...cors, "Access-Control-Max-Age": "86400" });
      res.end();
      return true;
    }
    if (p.startsWith("/.well-known/oauth-protected-resource") && req.method === "GET") return json(res, 200, prMetadata, { "Cache-Control": "public, max-age=3600" }), true;
    if (p.startsWith("/.well-known/oauth-authorization-server") && req.method === "GET") return json(res, 200, asMetadata, { "Cache-Control": "public, max-age=3600" }), true;
    if (p === "/oauth/register" && req.method === "POST") return await register(req, res), true;
    if (p === "/oauth/authorize" && (req.method === "GET" || req.method === "POST")) return await authorize(req, res, url), true;
    if (p === "/oauth/token" && req.method === "POST") return await token(req, res), true;
    if (p === "/auth/token" && req.method === "POST") {
      if (!directSignIn) return json(res, 404, { error: "Sign-in without OAuth is turned off on this site" }, {}, false), true;
      return await direct(req, res), true;
    }
    json(res, 405, { error: "Method not allowed" });
    return true;
  }

  return {
    resource,
    issuer,
    handle,
    verifyAccess,
    challenge: (error) => `Bearer realm="vrm-content", resource_metadata="${metadataUrl}", scope="${SCOPE}"${error ? `, error="${error}"` : ""}`,
  };
}
