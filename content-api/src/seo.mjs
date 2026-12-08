// SEO check of the live site's own pages: reads every prerendered <route>/index.html in the web root
// (the HTML search engines get) and the sitemaps, and lists what to fix, page by page.
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set(["assets", "uploads", "node_modules", "content-api", "dist", "src", "public", "scripts", "database", "docs", "test", "iis", "migrations", ".git", ".github", "app_data", "content-data"]);

const decode = (s) => String(s || "")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&nbsp;/g, " ")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1].toLowerCase()] = decode(m[3] ?? m[4]);
  return out;
}

async function findPages(root) {
  const out = [];
  async function walk(dir, rel) {
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith(".")) await walk(path.join(dir, e.name), `${rel}${e.name}/`);
      } else if (e.name === "index.html") {
        out.push({ urlPath: rel || "/", file: path.join(dir, e.name) });
      }
    }
  }
  await walk(root, "/");
  return out;
}

export function inspectHtml(html, urlPath, siteUrl) {
  const head = html.split(/<body[^>]*>/i)[0] || "";
  const body = html.slice(head.length);
  const metas = [...head.matchAll(/<meta\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const links = [...head.matchAll(/<link\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const meta = (k) => metas.find((m) => (m.name || m.property || "").toLowerCase() === k)?.content;
  const title = decode((head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "").trim();
  const canonical = links.find((l) => (l.rel || "").toLowerCase() === "canonical")?.href || "";
  const robots = (meta("robots") || "").toLowerCase();
  const visible = body.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");
  const h1 = [...visible.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => decode(m[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
  const headings = [...visible.matchAll(/<h([1-6])\b/gi)].map((m) => Number(m[1]));
  const skipped = headings.some((h, i) => i > 0 && h > headings[i - 1] + 1);
  const text = decode(visible.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  const words = text ? text.split(" ").filter((w) => /[a-z0-9]/i.test(w)).length : 0;
  const imgs = [...visible.matchAll(/<img\b[^>]*>/gi)].map((m) => attrs(m[0]));
  const noAlt = imgs.filter((i) => i.alt === undefined).length;
  const site = new URL(siteUrl);
  const hrefs = [...visible.matchAll(/<a\b[^>]*href\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => decode(m[2] ?? m[3]));
  const internal = new Set();
  for (const h of hrefs) {
    try {
      const u = new URL(h, siteUrl);
      if (u.hostname.replace(/^www\./, "") === site.hostname.replace(/^www\./, "") && !/\.[a-z0-9]{2,5}$/i.test(u.pathname)) {
        internal.add(u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`);
      }
    } catch { /* not a URL */ }
  }
  const ldTypes = [];
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1]);
      for (const node of [j, ...(j["@graph"] || [])].flat()) if (node?.["@type"]) ldTypes.push(...[].concat(node["@type"]));
    } catch { ldTypes.push("(invalid JSON-LD)"); }
  }
  return {
    path: urlPath,
    title,
    description: (meta("description") || "").trim(),
    canonical,
    noindex: robots.includes("noindex"),
    h1,
    headingOrderSkips: skipped,
    words,
    images: imgs.length,
    imagesWithoutAlt: noAlt,
    ogImage: !!meta("og:image"),
    structuredData: [...new Set(ldTypes)],
    lang: (html.match(/<html[^>]*\blang=["']([^"']+)/i) || [])[1] || "",
    internalLinks: [...internal],
  };
}

/** Paths web.config marks noindex with an X-Robots-Tag header (IIS <location path="...">), e.g. /login/. */
async function headerNoindex(root) {
  let xml = "";
  try { xml = await fs.promises.readFile(path.join(root, "web.config"), "utf8"); } catch { return new Set(); }
  const out = new Set();
  for (const m of xml.matchAll(/<location\s+path="([^"]+)"[^>]*>([\s\S]*?)<\/location>/gi)) {
    if (/name="X-Robots-Tag"\s+value="[^"]*noindex/i.test(m[2])) out.add(`/${m[1].replace(/^\/+|\/+$/g, "")}/`);
  }
  return out;
}

async function sitemapPaths(root, siteUrl) {
  const out = new Set();
  for (const f of ["sitemap.xml", "sitemap-content.xml"]) {
    let xml = "";
    try { xml = await fs.promises.readFile(path.join(root, f), "utf8"); } catch { continue; }
    for (const m of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)) {
      try {
        const u = new URL(decode(m[1]), siteUrl);
        if (!/\.xml$/i.test(u.pathname)) out.add(u.pathname);
      } catch { /* skip */ }
    }
  }
  return out;
}

/**
 * Audits every page. `traffic` (optional) maps path -> { views, lcp } from the analytics, so pages can
 * be ranked by how much a fix matters.
 */
export async function seoAudit({ siteRoot, siteUrl, traffic = new Map(), onlyPath, onlyIssues = true, limit = 50 }) {
  const root = path.resolve(siteRoot);
  const files = await findPages(root);
  const pages = [];
  const viaHeader = await headerNoindex(root);
  for (const f of files) {
    const html = await fs.promises.readFile(f.file, "utf8");
    const page = inspectHtml(html, f.urlPath, siteUrl);
    if (viaHeader.has(page.path)) page.noindex = true;
    pages.push(page);
  }
  const inSitemap = await sitemapPaths(root, siteUrl);
  const linkedFrom = new Map();
  for (const p of pages) for (const l of p.internalLinks) if (l !== p.path) linkedFrom.set(l, (linkedFrom.get(l) || 0) + 1);
  const titles = new Map();
  const descs = new Map();
  for (const p of pages.filter((x) => !x.noindex)) {
    if (p.title) titles.set(p.title, [...(titles.get(p.title) || []), p.path]);
    if (p.description) descs.set(p.description, [...(descs.get(p.description) || []), p.path]);
  }
  const base = siteUrl.replace(/\/+$/, "");

  const audited = pages.map((p) => {
    const issues = [];
    const add = (level, msg) => issues.push({ level, msg });
    // A page kept out of search (noindex) only needs to stay out of the sitemap; nothing else matters.
    if (p.noindex) {
      if (inSitemap.has(p.path)) add("error", "in the sitemap but marked noindex");
    } else {
    if (!p.title) add("error", "no <title>");
    else if (p.title.length > 65) add("warn", `title is ${p.title.length} characters; Google shows about 60`);
    else if (p.title.length < 25) add("warn", `title is ${p.title.length} characters; say more about the page`);
    if (!p.description) add("error", "no meta description");
    else if (p.description.length > 165) add("warn", `description is ${p.description.length} characters; Google shows about 155`);
    else if (p.description.length < 70) add("warn", `description is ${p.description.length} characters; aim for 120 to 155`);
    if (!p.canonical) add("error", "no canonical link");
    else if (p.canonical !== `${base}${p.path}`) add("warn", `canonical points to ${p.canonical}`);
    if (!p.h1.length) add("error", "no H1");
    else if (!p.h1.some(Boolean)) add("error", "no H1 text (the H1 is empty)");
    else if (p.h1.length > 1) add("warn", `${p.h1.length} H1 headings`);
    if (p.headingOrderSkips) add("info", "heading levels skip (e.g. H2 to H4)");
    if (!p.noindex && p.words < 250) add("warn", `thin content: ${p.words} words`);
    if (p.imagesWithoutAlt) add("warn", `${p.imagesWithoutAlt} image(s) without alt text`);
    if (!p.ogImage) add("info", "no og:image (link previews on WhatsApp and LinkedIn show no picture)");
    if (!p.structuredData.length) add("info", "no structured data");
    if (p.structuredData.includes("(invalid JSON-LD)")) add("error", "structured data is not valid JSON");
    if (!p.noindex && !inSitemap.has(p.path)) add("warn", "not in the sitemap");
    if (p.noindex && inSitemap.has(p.path)) add("error", "in the sitemap but marked noindex");
    if (!p.noindex && p.path !== "/" && !linkedFrom.get(p.path)) add("warn", "no other page links here (orphan page)");
    if (p.title && (titles.get(p.title) || []).length > 1) add("warn", `same title as ${titles.get(p.title).filter((x) => x !== p.path).slice(0, 3).join(", ")}`);
    if (p.description && (descs.get(p.description) || []).length > 1) add("warn", `same description as ${descs.get(p.description).filter((x) => x !== p.path).slice(0, 3).join(", ")}`);
    }
    const t = traffic.get(p.path);
    return {
      path: p.path,
      title: p.title,
      titleLength: p.title.length,
      descriptionLength: p.description.length,
      words: p.words,
      noindex: p.noindex,
      inboundLinks: linkedFrom.get(p.path) || 0,
      structuredData: p.structuredData,
      ...(t ? { views: t.views, lcpP75: t.lcp ?? null } : {}),
      issues,
      ...(onlyPath ? { description: p.description, canonical: p.canonical, h1: p.h1, images: p.images, internalLinksOut: p.internalLinks.length } : {}),
    };
  });

  const missingPages = [...inSitemap].filter((s) => !pages.some((p) => p.path === s));
  const weight = (r) => r.issues.reduce((a, i) => a + (i.level === "error" ? 10 : i.level === "warn" ? 3 : 1), 0) * (1 + Math.log10(1 + (r.views || 0)));
  let list = onlyPath ? audited.filter((r) => r.path === onlyPath) : audited;
  if (onlyIssues && !onlyPath) list = list.filter((r) => r.issues.some((i) => i.level !== "info"));
  list.sort((a, b) => weight(b) - weight(a));
  let robots = "";
  try { robots = await fs.promises.readFile(path.join(root, "robots.txt"), "utf8"); } catch { /* none */ }

  return {
    pagesChecked: pages.length,
    indexable: pages.filter((p) => !p.noindex).length,
    pagesWithErrors: audited.filter((r) => r.issues.some((i) => i.level === "error")).length,
    pagesWithWarnings: audited.filter((r) => r.issues.some((i) => i.level === "warn")).length,
    site: {
      sitemapUrls: inSitemap.size,
      sitemapUrlsWithoutPage: missingPages.slice(0, 20),
      robotsTxt: robots ? { found: true, listsSitemaps: (robots.match(/^sitemap:/gim) || []).length, blocksAll: /^disallow:\s*\/\s*$/im.test(robots) } : { found: false },
      duplicateTitles: [...titles.values()].filter((v) => v.length > 1).length,
      duplicateDescriptions: [...descs.values()].filter((v) => v.length > 1).length,
    },
    pages: list.slice(0, Math.max(1, Math.min(Number(limit) || 50, 300))),
    note: "Pages are ranked by how much fixing them matters: errors first, weighted by views. Checked from the built HTML in the web root, which is what search engines read.",
  };
}
