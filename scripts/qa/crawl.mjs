// Local crawl of the built site served by IIS Express (with the real web.config).
// Usage: node crawl.mjs <repo-root> <base-url>
import fs from "node:fs";
import path from "node:path";

const [root, base] = process.argv.slice(2);
const LIVE = "https://vrmstructures.in";
const results = { pass: 0, fail: [], notes: [] };
const ok = (cond, msg) => { if (cond) results.pass++; else results.fail.push(msg); };
const get = (p, opts = {}) => fetch(base + encodeURI(decodeURI(p)), { redirect: "manual", ...opts });

const sitemap = fs.readFileSync(path.join(root, "sitemap.xml"), "utf8");
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
ok(urls.length === 51, `sitemap has ${urls.length} URLs, expected 51`);

const internal = new Set();
const assets = new Set();
const pdfs = new Set();
const titles = new Map();
const descs = new Map();

for (const u of urls) {
  const p = u.replace(LIVE, "");
  const r = await get(p);
  const html = await r.text();
  ok(r.status === 200, `${p}: status ${r.status}`);
  ok((r.headers.get("content-type") || "").includes("text/html"), `${p}: content-type ${r.headers.get("content-type")}`);
  const canon = html.match(/<link rel="canonical" href="([^"]+)"/)?.[1];
  ok(canon === u, `${p}: canonical ${canon}`);
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/)?.[1] || "";
  ok(title.length > 10 && title.length <= 70, `${p}: title length ${title.length} "${title}"`);
  titles.set(title, [...(titles.get(title) || []), p]);
  const desc = html.match(/<meta name="description" content="([^"]*)"/)?.[1] || "";
  ok(desc.length >= 50 && desc.length <= 170, `${p}: description length ${desc.length}`);
  descs.set(desc, [...(descs.get(desc) || []), p]);
  const h1s = (html.match(/<h1[\s>]/g) || []).length;
  ok(h1s === 1, `${p}: ${h1s} h1 tags`);
  ok(!/name="robots" content="[^"]*noindex/.test(html), `${p}: noindex in sitemap page`);
  ok(html.includes("H1pvSz3TXv2ue1KzO7s0Lgrja64Hvv6-CdibM0eNp_8") && html.includes("aFGsUaVc6ttGupBrzj7MKTWlOSdsk3PdniV4yUchpVs"), `${p}: a Search Console verification tag is missing`);
  for (const m of html.matchAll(/application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try { JSON.parse(m[1]); results.pass++; } catch { results.fail.push(`${p}: invalid JSON-LD`); }
  }
  for (const m of html.matchAll(/\s(?:href|src)="([^"#]+)"/g)) {
    let h = m[1].replace(/&amp;/g, "&");
    if (h.startsWith(LIVE)) h = h.slice(LIVE.length) || "/";
    if (!h.startsWith("/") || h.startsWith("//")) continue;
    if (/\.pdf($|\?)/i.test(h)) pdfs.add(h.split("?")[0]);
    else if (/\.[a-z0-9]{2,5}($|\?)/i.test(h)) assets.add(h.split("?")[0]);
    else internal.add(h.split("?")[0]);
  }
}
for (const [t, ps] of titles) ok(ps.length === 1, `duplicate title "${t}": ${ps.join(", ")}`);
for (const [d, ps] of descs) ok(ps.length === 1, `duplicate description on ${ps.join(", ")}`);

// Every internal link in every page resolves (200, or a 301 to a page that is 200).
for (const h of internal) {
  const r = await get(h);
  if (r.status === 301 || r.status === 302) {
    const loc = r.headers.get("location") || "";
    const r2 = await get(loc.replace(LIVE, "").replace(/^https?:\/\/localhost:\d+/, ""));
    ok(r2.status === 200, `link ${h} -> ${loc} -> ${r2.status}`);
  } else ok(r.status === 200, `link ${h}: ${r.status}`);
}
// Every image, script, style, font and media file referenced.
for (const a of assets) {
  const r = await get(a, { method: "HEAD" });
  ok(r.status === 200 || r.status === 301, `asset ${a}: ${r.status}`);
}
// Every PDF linked: served as a real PDF (not a git symlink stub), or a 301 to one.
for (const f of pdfs) {
  let r = await get(f);
  if (r.status === 301) r = await get((r.headers.get("location") || "").replace(LIVE, ""));
  const buf = Buffer.from(await r.arrayBuffer());
  ok(r.status === 200 && buf.subarray(0, 5).toString() === "%PDF-" && buf.length > 20000, `pdf ${f}: ${r.status}, ${buf.length} bytes, starts ${JSON.stringify(buf.subarray(0, 5).toString())}`);
}

// Every 301 in web.config goes where it says, and the destination exists.
const wc = fs.readFileSync(path.join(root, "web.config"), "utf8");
const redirects = [...wc.matchAll(/<location path="([^"]+)">\s*<system\.webServer>\s*<httpRedirect enabled="true" destination="([^"]+)"/g)];
for (const [, from, rawTo] of redirects) {
  const to = rawTo.replace(/\$Q$/, "");
  if (rawTo.endsWith("$Q")) {
    const rq = await get(`/${from}?utm_source=test`);
    ok(rq.headers.get("location") === `${to}?utm_source=test`, `redirect /${from}?utm_source=test -> ${rq.headers.get("location")}`);
  }
  const r = await get(`/${from}`);
  ok(r.status === 301 && r.headers.get("location") === to, `redirect /${from}: ${r.status} -> ${r.headers.get("location")} (want ${to})`);
  const r2 = await get(to.replace(LIVE, ""), { method: "HEAD" });
  ok(r2.status === 200, `redirect target ${to}: ${r2.status}`);
}
results.notes.push(`${redirects.length} web.config redirects checked`);

// Unknown address: real 404 status with the app shell.
for (const p of ["/no-such-page/", "/products/no-such-product/", "/xyz.html"]) {
  const r = await get(p);
  const body = await r.text();
  ok(r.status === 404 && body.includes('id="root"'), `${p}: ${r.status} (want 404 with app shell)`);
}
// Files that must stay private on a web root that is also the repo root.
for (const p of ["/src/main.tsx", "/content-api/server.mjs", "/content-api/README.md", "/scripts/prerender.mjs", "/database/schema.sql", "/node_modules/react/package.json", "/dist/index.html", "/server.js", "/package.json", "/tsconfig.json", "/index.dev.html", "/.env", "/.git/config", "/.gitignore", "/README.md", "/web.config"]) {
  const r = await get(p);
  ok(r.status === 404 || r.status === 403 || r.status === 400, `${p} is public (${r.status})`);
}
// Search Console verification files, robots, sitemap.
for (const p of ["/google43ce9c78e89eaaf0.html", "/googledde660ee9f300a6e.html", "/robots.txt", "/sitemap.xml"]) {
  const r = await get(p);
  ok(r.status === 200, `${p}: ${r.status}`);
}
const robots = await (await get("/robots.txt")).text();
ok(/Sitemap:\s*https:\/\/vrmstructures\.in\/sitemap\.xml/i.test(robots), "robots.txt does not point to the sitemap");
// Headers.
const home = await get("/");
for (const h of ["strict-transport-security", "x-content-type-options", "referrer-policy", "x-frame-options"]) ok(home.headers.get(h), `home is missing header ${h}`);
ok(!home.headers.get("x-powered-by"), "X-Powered-By still sent");
const login = await get("/login/");
ok(/noindex/i.test(login.headers.get("x-robots-tag") || ""), `/login/ X-Robots-Tag: ${login.headers.get("x-robots-tag")}`);
const asset = [...assets].find((a) => a.startsWith("/assets/") && a.endsWith(".js"));
const ar = await get(asset, { method: "HEAD" });
results.notes.push(`cache-control on ${asset}: ${ar.headers.get("cache-control")}; on /: ${home.headers.get("cache-control")}`);

results.notes.push(`${urls.length} pages, ${internal.size} internal links, ${assets.size} files, ${pdfs.size} PDFs`);
console.log(JSON.stringify(results, null, 2));
process.exit(results.fail.length ? 1 : 0);
