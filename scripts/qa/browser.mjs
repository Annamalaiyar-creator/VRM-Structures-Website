// Browser pass over the built site served by IIS Express (real web.config), with a local content API.
// Usage: PROXY_BASE=http://localhost:8098 node browser.mjs <site-base> <api-base> <publisher-key> <out-dir>
// See docs/TESTING-2026-12-08.md for the full local setup (IIS Express, content API, proxy).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
// Playwright is not a dependency of the site: use a local install, else the global one (npm i -g playwright).
let playwright;
try { playwright = await import("playwright"); } catch {
  const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
  playwright = createRequire(`${globalRoot}/`)("playwright");
}
const { chromium } = playwright;

const [base, api, pubKey, out] = process.argv.slice(2);
fs.mkdirSync(path.join(out, "shots"), { recursive: true });
const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
const paths = [...sitemap.matchAll(/<loc>https:\/\/vrmstructures\.in([^<]*)<\/loc>/g)].map((m) => m[1]);
const report = { pass: 0, fail: [], notes: [] };
const ok = (c, m) => { if (c) report.pass++; else report.fail.push(m); };

const browser = await chromium.launch();
const VIEWPORTS = { desktop: { width: 1366, height: 900 }, mobile: { width: 390, height: 844, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } };
const SHOTS = ["/", "/products/", "/products/rcc-roof-mms/", "/contact/", "/quote/", "/articles/", "/articles/purlin-support-spacing/", "/downloads/", "/downloads/datasheet-waaree-elite/", "/solar-structure-manufacturer-tamil-nadu/", "/no-such-page/"];

async function newPage(vp, { debugStats = false } = {}) {
  const ctx = await browser.newContext({ userAgent: vp.isMobile ? "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", viewport: { width: vp.width, height: vp.height }, isMobile: vp.isMobile, hasTouch: vp.hasTouch, deviceScaleFactor: vp.deviceScaleFactor || 1 });
  if (debugStats) await ctx.addInitScript(() => localStorage.setItem("vrm-stats-debug", "1"));
  // The site sends to /api/content on its own domain; forward that to the local content API.
  if (!debugStats) await ctx.route("**/api/content/**", async (route) => {
    const req = route.request();
    const target = req.url().replace(/^https?:\/\/[^/]+\/api\/content/, `${api}/api/content`);
    try {
      const res = await fetch(target, { method: req.method(), headers: { ...req.headers(), origin: base }, body: req.method() === "GET" ? undefined : req.postDataBuffer() });
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    } catch { await route.abort(); }
  });
  // Outside services are not part of this test (fonts, analytics, maps, embeds).
  await ctx.route(/^https?:\/\/(?!localhost)/, (route) => route.abort());
  // WhatsApp opens in a new tab; answer it locally so the test can read the address.
  await ctx.route(/^https:\/\/wa\.me\//, (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>wa</title>" }));
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error" && !/net::ERR_FAILED|ERR_BLOCKED|Failed to load resource|Unable to load (articles|careers) from database/.test(m.text())) errors.push(`console: ${m.text().slice(0, 200)}`); });
  page.on("response", (r) => { if (r.url().startsWith(base) && r.status() >= 400 && !r.url().includes("/no-such") && !r.url().includes("not-a-product") && !r.url().includes("%E0") && !/\/api\/(articles|jobs)$/.test(r.url())) errors.push(`${r.status()} ${r.url()}`); });
  return { ctx, page, errors };
}

// 1. Every page at desktop and mobile size: no errors, one visible H1, nothing wider than the screen.
for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
  const { ctx, page, errors } = await newPage(vp);
  for (const p of paths) {
    errors.length = 0;
    await page.goto(base + p, { waitUntil: "load" });
    await page.waitForTimeout(900);
    const info = await page.evaluate(() => ({
      h1: [...document.querySelectorAll("h1")].filter((h) => h.offsetParent !== null && h.textContent.trim()).length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      text: document.body.innerText.length,
    }));
    ok(info.h1 === 1, `${vpName} ${p}: ${info.h1} visible H1`);
    ok(info.overflow <= 1, `${vpName} ${p}: page is ${info.overflow}px wider than the screen`);
    ok(info.text > 300, `${vpName} ${p}: only ${info.text} characters of text`);
    ok(errors.length === 0, `${vpName} ${p}: ${errors.join(" | ")}`);
    if (SHOTS.includes(p)) await page.screenshot({ path: path.join(out, "shots", `${vpName}${p.replace(/\//g, "_") || "_home"}.png`), fullPage: false });
  }
  await ctx.close();
}

// 2. The 404 page and a malformed product address both show a real page.
{
  const { ctx, page } = await newPage(VIEWPORTS.desktop);
  for (const p of ["/no-such-page/", "/products/%E0%A4/", "/products/not-a-product/"]) {
    const res = await page.goto(base + p, { waitUntil: "load" });
    await page.waitForFunction(() => /not found|doesn.t exist/i.test(document.body.innerText), null, { timeout: 8000 }).catch(() => {});
    const text = await page.evaluate(() => document.body.innerText);
    // Unknown products show the default product page (as the live site does); others the "not found" page. Both with HTTP 404.
    const want = p.startsWith("/products/") ? /Mounting Structure/i : /doesn.t exist/i;
    if (p.startsWith("/products/")) await page.waitForFunction(() => document.querySelector("h1"), null, { timeout: 8000 }).catch(() => {});
    const shown = await page.evaluate(() => document.body.innerText);
    ok(res.status() === 404 && shown.length > 500 && want.test(shown), `${p}: status ${res.status()}, shows ${JSON.stringify(shown.slice(0, 120))}`);
    report.notes.push(`${p}: HTTP ${res.status()}`);
  }
  await page.screenshot({ path: path.join(out, "shots", "desktop_malformed-product.png") });
  await ctx.close();
}

// 2b. Pages opened with tracking tags (ads, shares, campaigns) show the page itself, not "not found".
{
  const { ctx, page, errors } = await newPage(VIEWPORTS.desktop);
  for (const p of ["/?utm_source=test&utm_medium=cpc", "/?gclid=abc123", "/?fbclid=xyz", "/products/?utm_source=x", "/contact/?ref=1"]) {
    const res = await page.goto(base + p, { waitUntil: "load" });
    await page.waitForTimeout(1500);
    const shown = await page.evaluate(() => ({ text: document.body.innerText, title: document.title }));
    ok(res.status() === 200 && !/doesn.t exist|Page Not Found/i.test(shown.text + shown.title), `${p}: shows the not-found page (${shown.title})`);
  }
  ok(errors.length === 0, `tracking tags: ${errors.join(" | ")}`);
  await ctx.close();
}

// 3. Enquiry forms open WhatsApp with the enquiry filled in.
async function fillForm(page, form) {
  const fields = await form.locator("input:visible, textarea:visible, select:visible").all();
  for (const f of fields) {
    const tag = await f.evaluate((el) => el.tagName.toLowerCase());
    const type = (await f.getAttribute("type")) || "";
    const name = ((await f.getAttribute("name")) || (await f.getAttribute("placeholder")) || "").toLowerCase();
    if (tag === "select") { const opts = await f.locator("option").all(); if (opts.length > 1) await f.selectOption({ index: 1 }); continue; }
    if (["checkbox", "radio"].includes(type)) { await f.check().catch(() => {}); continue; }
    if (["submit", "button", "file", "hidden"].includes(type)) continue;
    const value = type === "email" || name.includes("email") ? "test.buyer@example.com" : type === "tel" || name.includes("phone") ? "9876543210" : type === "number" ? "50" : name.includes("pin") ? "600066" : tag === "textarea" ? "Local test enquiry: 50 kW RCC roof, please quote." : "Test Buyer";
    await f.fill(value).catch(() => {});
  }
}
for (const [p, label] of [["/contact/", "contact"], ["/quote/", "quote"]]) {
  for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
    const { ctx, page, errors } = await newPage(vp);
    await page.goto(base + p, { waitUntil: "load" });
    await page.waitForTimeout(800);
    const popupP = ctx.waitForEvent("page", { timeout: 6000 }).catch(() => null);
    if (label === "contact") {
      const form = page.locator("form").filter({ has: page.locator("[type=submit]") }).first();
      await fillForm(page, form);
      await form.locator("[type=submit]").first().click();
    } else {
      // The quote is a two-step wizard: structure, then state and phone.
      await page.locator("select").first().selectOption({ label: "Ground Mounted" });
      await page.getByRole("button", { name: /^Continue/ }).click();
      await page.locator("select").filter({ has: page.locator("option", { hasText: "Select State" }) }).selectOption({ label: "Tamil Nadu" });
      await page.getByPlaceholder("98843 09789").fill("9876543210");
      await page.getByRole("button", { name: /Send Quote Request on WhatsApp/ }).click();
    }
    const popup = await popupP;
    const url = popup ? popup.url() : page.url();
    const decoded = decodeURIComponent(url);
    ok(/wa\.me\/91\d{10}\?text=/.test(url) && decoded.includes("9876543210") && (label === "quote" || decoded.includes("Test Buyer")), `${vpName} ${label} form: went to ${url.slice(0, 140)}`);
    ok(errors.length === 0, `${vpName} ${label} form: ${errors.join(" | ")}`);
    report.notes.push(`${vpName} ${label} form -> ${decoded.slice(0, 160).replace(/\n/g, " / ")}`);
    await ctx.close();
  }
}

// 4. When on-demand code fails to download, the page survives.
{
  const { ctx, page } = await newPage(VIEWPORTS.desktop);
  await ctx.route(/\/assets\/(RCCRoof3DViewer|Product3DViewer)[^/]*\.js$/, (route) => route.abort());
  for (const p of ["/", "/products/rcc-roof-mms/"]) {
    await page.goto(base + p, { waitUntil: "load" });
    await page.evaluate(async () => { for (let y = 0; y < document.body.scrollHeight; y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } });
    await page.waitForTimeout(1500);
    const info = await page.evaluate(() => ({ h1: document.querySelectorAll("h1").length, text: document.body.innerText.length }));
    ok(info.h1 === 1 && info.text > 500, `3D viewer blocked on ${p}: page emptied (h1 ${info.h1}, text ${info.text})`);
  }
  await ctx.close();
}
{
  // A page's own code failing: one fresh load, never a loop.
  const { ctx, page } = await newPage(VIEWPORTS.desktop);
  let loads = 0;
  page.on("request", (r) => { if (r.resourceType() === "document" && r.frame() === page.mainFrame()) loads++; });
  await page.goto(base + "/", { waitUntil: "load" });
  await ctx.route(/\/assets\/ContactPage[^/]*\.js$/, (route) => route.abort());
  await page.evaluate(() => { const a = [...document.querySelectorAll("a[href='/contact/']")][0]; a?.click(); });
  await page.waitForTimeout(4000);
  ok(loads <= 3, `blocked page code: ${loads} page loads (a reload loop?)`);
  report.notes.push(`blocked ContactPage chunk: ${loads} navigations, ended on ${page.url()}`);
  await ctx.close();
}

// 5. Analytics end to end: browse with the tracker on, then read the reports through MCP.
{
  const { ctx, page, errors } = await newPage(VIEWPORTS.mobile, { debugStats: true });
  const base = process.env.PROXY_BASE;
  await page.goto(base + "/?utm_source=localtest&utm_medium=test", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.scrollTo(0, 2000));
  await page.waitForTimeout(600);
  await page.evaluate(() => { const a = document.querySelector("a[href='/products/']"); a?.click(); });
  await page.waitForTimeout(1500);
  const wa = page.locator("a[href*='wa.me']").first();
  if (await wa.count()) {
    await wa.evaluate((a) => a.addEventListener("click", (e) => e.preventDefault(), { once: true }));
    await wa.click({ force: true });
  }
  await page.goto(base + "/no-such-page/", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  await page.goto(base + "/contact/", { waitUntil: "load" });
  await page.waitForTimeout(1500);
  await ctx.close(); // pagehide: engagement and vitals go out
  await new Promise((r) => setTimeout(r, 1500));
  ok(errors.length === 0, `analytics browse: ${errors.join(" | ")}`);

  const call = async (name, args) => {
    const r = await fetch(`${api}/api/content/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${pubKey}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const j = await r.json();
    return JSON.parse(j.result?.content?.[0]?.text || "null");
  };
  const overview = await call("vrm_analytics", { report: "overview" });
  const pages = await call("vrm_analytics", { report: "pages" });
  const sources = await call("vrm_analytics", { report: "sources" });
  const leads = await call("vrm_analytics", { report: "leads" });
  const nf = await call("vrm_analytics", { report: "not_found" });
  const perf = await call("vrm_analytics", { report: "performance" });
  const seo = await call("vrm_seo_audit", {});
  fs.writeFileSync(path.join(out, "analytics-e2e.json"), JSON.stringify({ overview, pages, sources, leads, nf, perf, seo }, null, 2));
  const s = JSON.stringify({ overview, pages, sources, leads, nf });
  ok(s.includes("/products/") && s.includes("/contact/"), "analytics: page views missing");
  ok(s.includes("localtest"), "analytics: utm source missing");
  ok(/whatsapp/i.test(s), "analytics: WhatsApp lead missing");
  ok(s.includes("/no-such-page/"), "analytics: 404 visit missing");
  ok(!JSON.stringify(nf).includes('"path":"/"'), "analytics: home page with utm tags counted as not found");
  ok(!JSON.stringify(pages).match(/"\/no-such-page\/"[^}]*"views":\s*[1-9]/), "analytics: 404 counted as a page view");
  report.notes.push(`analytics overview: ${JSON.stringify(overview).slice(0, 300)}`);
  report.notes.push(`seo audit: ${JSON.stringify(seo).slice(0, 300)}`);
}

await browser.close();
fs.writeFileSync(path.join(out, "browser-result.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.fail.length ? 1 : 0);
