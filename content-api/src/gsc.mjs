// Google Search Console, read only: what people searched before they saw or clicked vrmstructures.in,
// and where the site ranks. This is the one thing the site cannot measure itself, because it happens
// on Google before the visit. Optional: set GSC_SERVICE_ACCOUNT_FILE to a Google service account key
// (a JSON file outside the web root) and add that account's email as a user of the Search Console
// property. No npm packages: the service account's token is signed with node:crypto.
import fs from "node:fs";
import path from "node:path";
import { createSign } from "node:crypto";

const SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
const API = "https://www.googleapis.com/webmasters/v3";
const b64url = (s) => Buffer.from(s).toString("base64url");

/** A Google service account key (the JSON Google Cloud downloads), checked and reduced to what is used. */
export function parseServiceAccount(j) {
  if (typeof j === "string") {
    try { j = JSON.parse(j); } catch { throw new Error("The key is not valid JSON"); }
  }
  if (!j || j.type !== "service_account" || !j.client_email || !String(j.private_key || "").includes("PRIVATE KEY")) {
    throw new Error("This is not a Google service account key (expected the JSON file with type \"service_account\", client_email and private_key)");
  }
  const tokenUri = j.token_uri || "https://oauth2.googleapis.com/token";
  if (!/^https:\/\/oauth2\.googleapis\.com\//.test(tokenUri)) throw new Error("The key's token_uri is not Google's");
  return { email: j.client_email, key: j.private_key, tokenUri, projectId: j.project_id || "" };
}

export function loadServiceAccount(file) {
  return parseServiceAccount(fs.readFileSync(file, "utf8"));
}

export function createSearchConsole({ account, site = "", siteUrl = "https://vrmstructures.in", fetchImpl = fetch }) {
  let token = null;
  let resolvedSite = site;

  async function accessToken() {
    if (token && token.exp - 60 > Date.now() / 1000) return token.value;
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(JSON.stringify({ iss: account.email, scope: SCOPE, aud: account.tokenUri, iat: now, exp: now + 3600 }))}`;
    const sig = createSign("RSA-SHA256").update(unsigned).sign(account.key, "base64url");
    const res = await fetchImpl(account.tokenUri, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }).toString(),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new Error(`Google sign-in for Search Console failed: ${j.error_description || j.error || res.status}`);
    token = { value: j.access_token, exp: now + Number(j.expires_in || 3600) };
    return token.value;
  }

  async function call(url, body) {
    const res = await fetchImpl(url, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${await accessToken()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = j.error?.message || res.status;
      if (res.status === 403) throw new Error(`Search Console refused (${msg}). Add ${account.email} as a user of the property in Search Console > Settings > Users and permissions.`);
      throw new Error(`Search Console: ${msg}`);
    }
    return j;
  }

  /** The property: GSC_SITE, else the one this account can see that covers the site's domain. */
  async function property() {
    if (resolvedSite) return resolvedSite;
    const host = new URL(siteUrl).hostname.replace(/^www\./, "");
    const list = (await call(`${API}/sites`)).siteEntry || [];
    const pick = list.find((s) => s.siteUrl === `sc-domain:${host}`) || list.find((s) => s.siteUrl.includes(host));
    if (!pick) throw new Error(`${account.email} cannot see a Search Console property for ${host}. Add it as a user of the property.`);
    resolvedSite = pick.siteUrl;
    return resolvedSite;
  }

  async function query({ startDate, endDate, dimensions, filters = [], rowLimit = 25 }) {
    const site = await property();
    const body = { startDate, endDate, dimensions, rowLimit, dataState: "final", ...(filters.length ? { dimensionFilterGroups: [{ filters }] } : {}) };
    const j = await call(`${API}/sites/${encodeURIComponent(site)}/searchAnalytics/query`, body);
    return (j.rows || []).map((r) => ({
      ...Object.fromEntries(dimensions.map((d, i) => [d, r.keys[i]])),
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: Math.round(r.ctr * 1000) / 10,
      position: Math.round(r.position * 10) / 10,
    }));
  }

  return { query, property };
}

export const GSC_REPORTS = ["overview", "queries", "pages", "page_queries", "opportunities", "countries", "devices", "dates"];

/** One Search Console report. Data lags about 2 days, so the range ends 2 days ago. */
export async function searchConsoleReport(gsc, kind, { days = 28, path: onlyPath, limit = 25, siteUrl = "https://vrmstructures.in" } = {}) {
  const end = new Date(Date.now() - 2 * 86_400_000);
  const start = new Date(end.getTime() - (Math.max(1, Math.min(Number(days) || 28, 480)) - 1) * 86_400_000);
  const range = { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
  const n = Math.max(1, Math.min(Number(limit) || 25, 1000));
  const pageUrl = onlyPath ? `${siteUrl.replace(/\/+$/, "")}${onlyPath}` : null;
  const pageFilter = pageUrl ? [{ dimension: "page", operator: "equals", expression: pageUrl }] : [];
  const base = { range, property: await gsc.property() };

  if (kind === "overview") {
    const [total] = await gsc.query({ ...range, dimensions: [], rowLimit: 1 });
    const queries = await gsc.query({ ...range, dimensions: ["query"], rowLimit: 10 });
    const pages = await gsc.query({ ...range, dimensions: ["page"], rowLimit: 10 });
    return { ...base, totals: total || { clicks: 0, impressions: 0 }, topQueries: queries, topPages: pages };
  }
  if (kind === "queries") return { ...base, rows: await gsc.query({ ...range, dimensions: ["query"], filters: pageFilter, rowLimit: n }) };
  if (kind === "pages") return { ...base, rows: await gsc.query({ ...range, dimensions: ["page"], rowLimit: n }) };
  if (kind === "page_queries") {
    if (!pageUrl) throw new Error("page_queries needs path, e.g. /products/rcc-roof-mms/");
    return { ...base, page: pageUrl, rows: await gsc.query({ ...range, dimensions: ["query"], filters: pageFilter, rowLimit: n }) };
  }
  if (kind === "countries") return { ...base, rows: await gsc.query({ ...range, dimensions: ["country"], rowLimit: n }) };
  if (kind === "devices") return { ...base, rows: await gsc.query({ ...range, dimensions: ["device"], rowLimit: 5 }) };
  if (kind === "dates") return { ...base, rows: await gsc.query({ ...range, dimensions: ["date"], rowLimit: 500 }) };
  if (kind === "opportunities") {
    const rows = await gsc.query({ ...range, dimensions: ["query", "page"], rowLimit: 1000 });
    const nearPageOne = rows.filter((r) => r.position > 3 && r.position <= 20 && r.impressions >= 10).sort((a, b) => b.impressions - a.impressions).slice(0, n);
    const lowCtr = rows.filter((r) => r.position <= 5 && r.impressions >= 20 && r.ctr < 3).sort((a, b) => b.impressions - a.impressions).slice(0, n);
    return {
      ...base,
      nearPageOne,
      lowClickThrough: lowCtr,
      note: "nearPageOne: searches where the site ranks 4 to 20; improving that page's content for the query can lift it into the top 3. lowClickThrough: the site ranks in the top 5 but few click; rewrite that page's title and description.",
    };
  }
  throw new Error(`unknown report ${kind}`);
}

/**
 * Where the Search Console connection lives at run time. A key named by GSC_SERVICE_ACCOUNT_FILE wins;
 * otherwise a publisher can install one through the API (PUT /settings/search-console, or
 * scripts/search-console.mjs), so connecting Search Console needs no access to the server itself.
 * The installed key is kept in `file` (outside the web root) and is never sent back by any route.
 */
export function createSearchConsoleSlot({ file = null, envFile = null, site = "", siteUrl = "https://vrmstructures.in", fetchImpl = fetch, log = console }) {
  let current = null;
  let source = "";
  const make = (account, s) => createSearchConsole({ account, site: s || site, siteUrl, fetchImpl });
  const stored = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };

  if (envFile) {
    try { current = { gsc: make(loadServiceAccount(envFile)), email: loadServiceAccount(envFile).email, site }; source = "server setting"; }
    catch (err) { log.error?.("[content-api] Search Console key in GSC_SERVICE_ACCOUNT_FILE not used:", err.message); }
  }
  if (!current && file) {
    const saved = stored();
    if (saved) {
      try { const acc = parseServiceAccount(saved.key); current = { gsc: make(acc, saved.site), email: acc.email, site: saved.site || site }; source = "installed through the API"; }
      catch (err) { log.error?.("[content-api] installed Search Console key not used:", err.message); }
    }
  }

  async function check(gsc) {
    try { return { property: await gsc.property(), propertyError: null }; }
    catch (err) {
      if (/sign-in for Search Console failed/.test(err.message)) throw Object.assign(new Error(err.message), { status: 400 });
      return { property: null, propertyError: err.message };
    }
  }

  return {
    get: () => current?.gsc || null,
    async status() {
      if (!current) return { connected: false, canInstall: !!file && source !== "server setting" };
      const c = await check(current.gsc);
      return { connected: true, source, account: current.email, ...c };
    },
    /** Checks the key with Google (sign-in must work) and saves it. The property may be shared later. */
    async install(keyJson, { site: s = "" } = {}) {
      if (!file) throw Object.assign(new Error("Installing a key needs CONTENT_DIR or SETTINGS_DIR on the server"), { status: 501 });
      if (source === "server setting") throw Object.assign(new Error("Search Console is set by GSC_SERVICE_ACCOUNT_FILE on the server; change it there"), { status: 409 });
      if (s && !/^(sc-domain:[a-z0-9.-]+|https?:\/\/[^\s]+\/)$/i.test(s)) throw Object.assign(new Error("site must be like sc-domain:vrmstructures.in or https://vrmstructures.in/"), { status: 400 });
      let account;
      try { account = parseServiceAccount(keyJson); } catch (err) { throw Object.assign(err, { status: 400 }); }
      const gsc = make(account, s);
      const c = await check(gsc);
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      const raw = typeof keyJson === "string" ? JSON.parse(keyJson) : keyJson;
      await fs.promises.writeFile(file, JSON.stringify({ installedAt: new Date().toISOString(), site: s, key: raw }), { mode: 0o600 });
      current = { gsc, email: account.email, site: s || site };
      source = "installed through the API";
      return { connected: true, source, account: account.email, ...c };
    },
    async remove() {
      if (source === "server setting") throw Object.assign(new Error("Search Console is set by GSC_SERVICE_ACCOUNT_FILE on the server; change it there"), { status: 409 });
      if (file) await fs.promises.rm(file, { force: true });
      current = null;
      source = "";
      return { connected: false };
    },
  };
}
