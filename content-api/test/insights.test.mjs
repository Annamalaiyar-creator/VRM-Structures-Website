// node --test content-api/test/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { createContentApi } from "../src/app.mjs";
import { parseKeys, sha256 } from "../src/auth.mjs";
import { FileStore } from "../src/stores.mjs";
import { AnalyticsStore, classify, normPath, report } from "../src/analytics.mjs";
import { createInsights } from "../src/insights.mjs";
import { seoAudit } from "../src/seo.mjs";
import { createSearchConsole, searchConsoleReport } from "../src/gsc.mjs";

const KEY = "vrm_insights_test_key";
const SITE = "https://vrmstructures.in";
const PHONE = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36";
const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

function page({ title, description, canonical, h1 = "Heading", words = 400, links = [], noindex = false, img = '<img src="/a.jpg" alt="A structure">' }) {
  const body = Array.from({ length: words }, (_, i) => `word${i}`).join(" ");
  return `<!doctype html><html lang="en-IN"><head><title>${title}</title>
<meta name="description" content="${description}">${canonical ? `<link rel="canonical" href="${canonical}">` : ""}
${noindex ? '<meta name="robots" content="noindex">' : ""}<meta property="og:image" content="${SITE}/og.png">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"VRM"}</script></head>
<body><div id="root"><h1>${h1}</h1><p>${body}</p>${img}${links.map((l) => `<a href="${l}">x</a>`).join("")}</div></body></html>`;
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-insights-"));
  const site = path.join(dir, "site");
  const write = (rel, html) => { fs.mkdirSync(path.join(site, rel), { recursive: true }); fs.writeFileSync(path.join(site, rel, "index.html"), html); };
  const desc = "VRM Structures makes hot-dip galvanized solar mounting structures in Chennai for rooftop and ground projects.";
  write("", page({ title: "Solar Mounting Structures Manufacturer in Chennai | VRM", description: desc, canonical: `${SITE}/`, links: ["/products/", "/products/rcc-roof-mms/"] }));
  write("products", page({ title: "Solar Mounting Structure Products | VRM Structures", description: `${desc} Products.`, canonical: `${SITE}/products/`, links: ["/products/rcc-roof-mms/"] }));
  write("products/rcc-roof-mms", page({ title: "RCC Roof Solar Mounting Structure | VRM Structures", description: "Short.", canonical: `${SITE}/products/rcc-roof-mms/`, words: 120, img: '<img src="/b.jpg">' }));
  write("orphan-page", page({ title: "Solar Mounting Structure Products | VRM Structures", description: desc, canonical: "" , h1: "" }));
  write("assets", "<html>not a page</html>");
  fs.writeFileSync(path.join(site, "sitemap.xml"), `<?xml version="1.0"?><urlset><url><loc>${SITE}/</loc></url><url><loc>${SITE}/products/</loc></url><url><loc>${SITE}/products/rcc-roof-mms/</loc></url><url><loc>${SITE}/gone/</loc></url></urlset>`);
  fs.writeFileSync(path.join(site, "robots.txt"), `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);

  const analytics = new AnalyticsStore(path.join(dir, "analytics"));
  const insights = createInsights({ analytics, siteRoot: site, siteUrl: SITE });
  const api = createContentApi({ store: new FileStore(path.join(dir, "content")), keys: parseKeys(`t:writer:${sha256(KEY)}`), analytics, insights, siteUrl: SITE });
  const server = http.createServer(api);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const beacon = (events, { ua = PHONE, origin = SITE, ip = "203.0.113.9" } = {}) => fetch(`${base}/collect`, {
    method: "POST",
    headers: { "Content-Type": "text/plain", "User-Agent": ua, ...(origin ? { Origin: origin } : {}), "X-Forwarded-For": ip },
    body: JSON.stringify(events),
  });
  const tool = async (name, args) => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const j = await res.json();
    return j.result;
  };
  return { dir, site, base, analytics, beacon, tool, close: () => new Promise((r) => server.close(r)) };
}

test("the site's beacon is stored without IP addresses; bots and other sites are refused", async () => {
  const t = await setup();
  try {
    assert.equal((await t.beacon([{ t: "pv", p: "/products/RCC-Roof-MMS?x=1", r: "https://www.google.co.in/", w: 390, tz: "Asia/Kolkata", l: "en-IN" }])).status, 204);
    assert.equal((await t.beacon([{ t: "pv", p: "/" }], { origin: "https://evil.example" })).status, 403);
    assert.equal((await t.beacon([{ t: "pv", p: "/" }], { origin: null })).status, 403);
    assert.equal((await t.beacon([{ t: "pv", p: "/" }], { ua: "Mozilla/5.0 (compatible; Googlebot/2.1)" })).status, 204);
    const pre = await fetch(`${t.base}/collect`, { method: "OPTIONS", headers: { Origin: SITE } });
    assert.equal(pre.headers.get("access-control-allow-origin"), SITE);

    const files = fs.readdirSync(path.join(t.dir, "analytics"));
    const day = files.find((f) => f.endsWith(".jsonl"));
    const lines = fs.readFileSync(path.join(t.dir, "analytics", day), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 1, "the bot was dropped");
    const e = lines[0];
    assert.equal(e.p, "/products/rcc-roof-mms/");
    assert.equal(e.ch, "search");
    assert.equal(e.src, "Google");
    assert.equal(e.d, "mobile");
    assert.ok(!JSON.stringify(lines).includes("203.0.113.9"), "no IP address is stored");
    assert.equal(e.v.length, 16);
    assert.ok(files.some((f) => f.startsWith(".salt-")), "a daily salt exists");
  } finally { await t.close(); }
});

test("sources are classified: search, AI assistants, social, campaigns, direct, internal", () => {
  const c = (r, utm) => classify(r, utm, "vrmstructures.in");
  assert.deepEqual(c("https://www.bing.com/search?q=x"), { ch: "search", src: "Bing" });
  assert.deepEqual(c("https://chatgpt.com/"), { ch: "ai", src: "ChatGPT" });
  assert.deepEqual(c("https://www.perplexity.ai/search"), { ch: "ai", src: "Perplexity" });
  assert.deepEqual(c("https://gemini.google.com/app"), { ch: "ai", src: "Gemini" });
  assert.deepEqual(c("https://www.linkedin.com/feed/"), { ch: "social", src: "LinkedIn" });
  assert.deepEqual(c("https://www.vrmstructures.in/about/"), { ch: "internal", src: "" });
  assert.deepEqual(c(""), { ch: "direct", src: "" });
  assert.deepEqual(c("https://solarquarter.com/news"), { ch: "referral", src: "solarquarter.com" });
  assert.deepEqual(c("", { s: "google", m: "cpc" }), { ch: "paid", src: "Google" });
  assert.deepEqual(c("", { s: "brochure-qr", m: "print" }), { ch: "campaign", src: "brochure-qr" });
  assert.equal(normPath("/Downloads"), "/downloads/");
  assert.equal(normPath("/brochure.pdf"), "/brochure.pdf");
});

test("reports: overview, pages, page, sources, performance, leads, not found, audience, realtime", async () => {
  const t = await setup();
  try {
    // Visitor A: Google -> product page (reads 40 s, scrolls 80%) -> WhatsApp enquiry.
    await t.beacon([{ t: "pv", p: "/products/rcc-roof-mms/", r: "https://www.google.com/", w: 390, ttl: "RCC Roof" }]);
    await t.beacon([{ t: "eng", p: "/products/rcc-roof-mms/", ms: 40000, sc: 80 }, { t: "vit", p: "/products/rcc-roof-mms/", w: 390, lcp: 3100, cls: 0.02, inp: 120, fcp: 1500, ttfb: 400 }]);
    await t.beacon([{ t: "ev", n: "generate_lead", p: "/products/rcc-roof-mms/", m: "whatsapp" }]);
    // Visitor B (desktop): ChatGPT -> home, leaves after 3 s (a bounce).
    const b = { ua: DESKTOP, ip: "198.51.100.7" };
    await t.beacon([{ t: "pv", p: "/", r: "https://chatgpt.com/", w: 1440 }], b);
    await t.beacon([{ t: "eng", p: "/", ms: 3000, sc: 20 }, { t: "vit", p: "/", w: 1440, lcp: 1800, cls: 0.3, inp: 80, ttfb: 300 }], b);
    // Visitor C: a broken old link.
    await t.beacon([{ t: "pv", p: "/old-page.aspx", r: "https://facebook.com/", nf: 1 }], { ip: "192.0.2.44" });

    const o = (await t.tool("vrm_analytics", { report: "overview" })).structuredContent;
    assert.equal(o.views, 2);
    assert.equal(o.visitors, 2);
    assert.equal(o.sessions, 2);
    assert.equal(o.leads, 1);
    assert.equal(o.conversionRate, 50);
    assert.equal(o.bounceRate, 50);
    assert.equal(o.notFoundViews, 1);
    assert.equal(o.vitals.lcp.p75, 3100);
    assert.ok(o.dailyViews.length >= 1);

    const pages = (await t.tool("vrm_analytics", { report: "pages" })).structuredContent.pages;
    const prod = pages.find((p) => p.path === "/products/rcc-roof-mms/");
    assert.equal(prod.avgEngagedSeconds, 40);
    assert.equal(prod.avgScrollPercent, 80);
    assert.equal(prod.leads, 1);
    assert.equal(prod.title, "RCC Roof");
    assert.equal(prod.vitals.lcp.rating, "needs improvement");

    const one = (await t.tool("vrm_analytics", { report: "page", path: "/products/rcc-roof-mms" })).structuredContent;
    assert.equal(one.views, 1);
    assert.equal(one.cameFrom[0].from, "(entered from search: Google)");
    assert.equal(one.leadsByMethod[0].method, "whatsapp");

    const src = (await t.tool("vrm_analytics", { report: "sources" })).structuredContent;
    assert.deepEqual(src.aiAssistants, [{ assistant: "ChatGPT", sessions: 1 }]);
    assert.equal(src.sources.find((s) => s.source === "Google").conversionRate, 100);

    const perf = (await t.tool("vrm_analytics", { report: "performance" })).structuredContent;
    assert.equal(perf.desktop.cls.rating, "poor");
    assert.equal(perf.mobile.lcp.p75, 3100);

    const leads = (await t.tool("vrm_analytics", { report: "leads" })).structuredContent;
    assert.deepEqual(leads.byMethod, [{ method: "whatsapp", leads: 1 }]);
    assert.deepEqual(leads.byChannel, [{ channel: "search", sessionsWithLead: 1 }]);

    const nf = (await t.tool("vrm_analytics", { report: "not_found" })).structuredContent;
    assert.deepEqual(nf.pages[0], { path: "/old-page.aspx", views: 1, from: ["Facebook"] });

    const aud = (await t.tool("vrm_analytics", { report: "audience" })).structuredContent;
    assert.ok(aud.devices.some((d) => d.device === "desktop"));
    const live = (await t.tool("vrm_analytics", { report: "realtime" })).structuredContent;
    assert.equal(live.activeVisitorsLast30Minutes, 3);

    const bad = await t.tool("vrm_analytics", { report: "nope" });
    assert.equal(bad.isError, true);
  } finally { await t.close(); }
});

test("the overview compares with the previous period", () => {
  const day = 86_400_000;
  const now = Date.now();
  const pv = (ts, v) => ({ ts, t: "pv", v, p: "/", ch: "direct", d: "mobile" });
  const r = report("overview", [pv(now, "a"), pv(now, "b"), pv(now, "c"), pv(now, "d")], { prev: [pv(now - 30 * day, "x"), pv(now - 30 * day, "y")] });
  assert.equal(r.views, 4);
  assert.equal(r.change.views, 100);
  assert.equal(r.previous.views, 2);
});

test("SEO check finds what to fix, ranked, from the built pages", async () => {
  const t = await setup();
  try {
    const r = (await t.tool("vrm_seo_audit", {})).structuredContent;
    assert.equal(r.pagesChecked, 4, "assets/ is not a page");
    assert.deepEqual(r.site.sitemapUrlsWithoutPage, ["/gone/"]);
    assert.equal(r.site.robotsTxt.listsSitemaps, 1);
    const byPath = Object.fromEntries(r.pages.map((p) => [p.path, p.issues.map((i) => i.msg).join(" | ")]));
    assert.match(byPath["/products/rcc-roof-mms/"], /description is 6 characters/);
    assert.match(byPath["/products/rcc-roof-mms/"], /thin content/);
    assert.match(byPath["/products/rcc-roof-mms/"], /1 image\(s\) without alt/);
    assert.match(byPath["/orphan-page/"], /no canonical/);
    assert.match(byPath["/orphan-page/"], /no H1/);
    assert.match(byPath["/orphan-page/"], /not in the sitemap/);
    assert.match(byPath["/orphan-page/"], /orphan page/);
    assert.match(byPath["/orphan-page/"], /same title as \/products\//);
    assert.equal(byPath["/"], "same description as /orphan-page/", "the home page's only problem is the copied description");

    const one = (await t.tool("vrm_seo_audit", { path: "/products/rcc-roof-mms" })).structuredContent.pages[0];
    assert.equal(one.canonical, `${SITE}/products/rcc-roof-mms/`);
    assert.equal(one.inboundLinks, 2);
  } finally { await t.close(); }
});

test("the SEO check reads real prerendered pages", { skip: !fs.existsSync(new URL("../../products/index.html", import.meta.url)) }, async () => {
  const root = path.resolve(new URL("../..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const r = await seoAudit({ siteRoot: root, siteUrl: SITE, onlyIssues: false, limit: 300 });
  assert.ok(r.pagesChecked > 30, `found ${r.pagesChecked} pages`);
  const home = r.pages.find((p) => p.path === "/");
  assert.ok(home.title.length > 10);
  assert.ok(home.structuredData.length > 0);
});

test("Search Console: signs in as the service account and shapes reports", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const reply = (j, status = 200) => ({ ok: status < 300, status, json: async () => j });
    if (url === "https://oauth2.googleapis.com/token") {
      const assertion = new URLSearchParams(init.body).get("assertion");
      const [h, c, sig] = assertion.split(".");
      assert.ok(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, sig, "base64url"), "JWT is signed with the key");
      assert.equal(JSON.parse(Buffer.from(c, "base64url")).scope, "https://www.googleapis.com/auth/webmasters.readonly");
      return reply({ access_token: "ya29.test", expires_in: 3600 });
    }
    assert.equal(init.headers.Authorization, "Bearer ya29.test");
    if (url.endsWith("/sites")) return reply({ siteEntry: [{ siteUrl: "https://other.example/" }, { siteUrl: "sc-domain:vrmstructures.in" }] });
    const body = JSON.parse(init.body);
    if (body.dimensions.join() === "query,page") {
      return reply({ rows: [
        { keys: ["solar structure manufacturer chennai", `${SITE}/`], clicks: 4, impressions: 300, ctr: 0.013, position: 7.4 },
        { keys: ["vrm structures", `${SITE}/`], clicks: 2, impressions: 90, ctr: 0.02, position: 1.2 },
        { keys: ["rare", `${SITE}/x/`], clicks: 0, impressions: 3, ctr: 0, position: 9 },
      ] });
    }
    return reply({ rows: [{ keys: body.dimensions.length ? ["solar mounting structure"] : [], clicks: 12, impressions: 800, ctr: 0.015, position: 11.26 }] });
  };
  const gsc = createSearchConsole({ account: { email: "seo@vrm.iam.gserviceaccount.com", key: privateKey.export({ type: "pkcs8", format: "pem" }), tokenUri: "https://oauth2.googleapis.com/token" }, fetchImpl });
  const q = await searchConsoleReport(gsc, "queries", { days: 28 });
  assert.equal(q.property, "sc-domain:vrmstructures.in");
  assert.deepEqual(q.rows[0], { query: "solar mounting structure", clicks: 12, impressions: 800, ctr: 1.5, position: 11.3 });
  const opp = await searchConsoleReport(gsc, "opportunities", {});
  assert.equal(opp.nearPageOne.length, 1);
  assert.equal(opp.nearPageOne[0].query, "solar structure manufacturer chennai");
  assert.equal(opp.lowClickThrough[0].query, "vrm structures");
  await searchConsoleReport(gsc, "page_queries", { path: "/products/", siteUrl: SITE });
  const last = JSON.parse(calls.at(-1).init.body);
  assert.deepEqual(last.dimensionFilterGroups[0].filters[0], { dimension: "page", operator: "equals", expression: `${SITE}/products/` });
  assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 1, "the Google token is reused");
  await assert.rejects(searchConsoleReport(gsc, "page_queries", {}), /needs path/);
});

test("tools explain how to connect what is not set up", async () => {
  const insights = createInsights({});
  assert.match((await insights.call("vrm_search_console", {})).text, /search-console.mjs connect/);
  assert.equal((await insights.call("vrm_analytics", {})).isError, true);
  assert.equal(await insights.call("vrm_list", {}), null, "other tools pass through");
});

test("a publisher connects Search Console through the API; the key is checked, kept and never returned", async () => {
  const { createSearchConsoleSlot } = await import("../src/gsc.mjs");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const keyJson = { type: "service_account", project_id: "cfd-seo", client_email: "vrm-seo@cfd-seo.iam.gserviceaccount.com", private_key: pem, token_uri: "https://oauth2.googleapis.com/token" };
  let shared = false;
  const fetchImpl = async (url, init = {}) => {
    const reply = (j, status = 200) => ({ ok: status < 300, status, json: async () => j });
    if (url.startsWith("https://oauth2.googleapis.com/")) return reply({ access_token: "ya29.x", expires_in: 3600 });
    if (url.endsWith("/sites")) return reply({ siteEntry: shared ? [{ siteUrl: "https://vrmstructures.in/" }] : [] });
    return reply({ rows: [{ keys: ["solar mounting structure"], clicks: 3, impressions: 90, ctr: 0.033, position: 8.1 }] });
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-gsc-"));
  const file = path.join(dir, "settings", "search-console.json");
  const slot = createSearchConsoleSlot({ file, siteUrl: SITE, fetchImpl, log: { error() {} } });
  const insights = createInsights({ siteUrl: SITE, gsc: slot });
  const PUB = "vrm_pub_key";
  const api = createContentApi({ store: new FileStore(path.join(dir, "content")), keys: parseKeys(`w:writer:${sha256(KEY)};p:publisher:${sha256(PUB)}`), insights, searchConsole: slot, siteUrl: SITE });
  const server = http.createServer(api);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (method, key, body) => fetch(`${base}/settings/search-console`, { method, headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  try {
    assert.equal((await req("GET")).status, 401);
    assert.equal((await req("PUT", KEY, { key: keyJson })).status, 403, "writers cannot");
    const junk = await req("PUT", PUB, { key: { type: "service_account", client_email: "x" } });
    assert.equal(junk.status, 400);
    assert.match((await junk.json()).error, /not a Google service account key/);
    assert.equal((await req("PUT", PUB, { key: { ...keyJson, token_uri: "https://evil.example/token" } })).status, 400);

    const put = await (await req("PUT", PUB, { key: keyJson })).json();
    assert.equal(put.connected, true);
    assert.equal(put.account, keyJson.client_email);
    assert.equal(put.property, null, "saved even before the property is shared");
    assert.match(put.propertyError, /Add it as a user/);
    assert.ok(fs.existsSync(file));

    shared = true;
    const st = await req("GET", PUB);
    const stText = await st.text();
    assert.equal(st.headers.get("cache-control"), "no-store");
    assert.ok(!stText.includes("PRIVATE KEY") && !stText.includes(pem.slice(40, 80)), "the key is never sent back");
    assert.equal(JSON.parse(stText).property, "https://vrmstructures.in/");

    const q = await insights.call("vrm_search_console", { report: "queries" });
    assert.equal(q.structured.rows[0].query, "solar mounting structure");

    // A restart picks the installed key up again.
    const again = createSearchConsoleSlot({ file, siteUrl: SITE, fetchImpl, log: { error() {} } });
    assert.ok(again.get());

    assert.equal((await (await req("DELETE", PUB)).json()).connected, false);
    assert.ok(!fs.existsSync(file));
    assert.match((await insights.call("vrm_search_console", {})).text, /search-console\.mjs connect/);
  } finally { await new Promise((r) => server.close(r)); }
});
