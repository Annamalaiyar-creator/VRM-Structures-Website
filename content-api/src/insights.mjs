// MCP tools that report how the site is doing: first-party analytics (src/analytics.mjs), an SEO check
// of the built pages (src/seo.mjs) and, when connected, Google Search Console (src/gsc.mjs).
import { REPORTS, report, normPath } from "./analytics.mjs";
import { seoAudit } from "./seo.mjs";
import { GSC_REPORTS, searchConsoleReport } from "./gsc.mjs";

const obj = (properties, required = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const days = { type: "integer", minimum: 1, maximum: 400, default: 28, description: "How many days back from today (ignored when from/to are given)" };
const ro = { readOnlyHint: true, openWorldHint: false };

export const INSIGHT_TOOLS = [
  {
    name: "vrm_analytics",
    title: "Site analytics",
    description: "The site's own visitor data, collected without cookies or outside services. Reports: overview (views, visitors, sessions, engaged time, bounce rate, leads and conversion rate, change against the previous period, top pages, channels, devices, daily trend, Core Web Vitals); pages (per page: views, entrances, bounce and exit rate, engaged time, scroll depth, leads, speed; filter with path prefix); page (one page in depth: daily views, where visitors came from and went next); sources (channels, referrers, search engines, social, AI assistants, UTM campaigns, with conversion rate); performance (real-visitor Core Web Vitals, p75, mobile vs desktop, slowest pages); leads (WhatsApp, call, email and form enquiries by page, channel and method); not_found (broken addresses visitors hit, for redirects); audience (devices, browsers, OS, time zones, languages, screen widths); realtime (last 30 minutes).",
    inputSchema: obj({
      report: { type: "string", enum: REPORTS, default: "overview" },
      days,
      from: { type: "string", description: "YYYY-MM-DD (with to)" },
      to: { type: "string", description: "YYYY-MM-DD" },
      path: { type: "string", description: "A page path for report page, or a path prefix for pages (e.g. /products/)" },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
    }),
    annotations: ro,
  },
  {
    name: "vrm_seo_audit",
    title: "SEO check of every page",
    description: "Reads the built HTML of every page (what search engines see) and the sitemaps, and lists what to fix: titles and descriptions (missing, too long, too short, duplicated), canonical links, H1s and heading order, thin content, images without alt text, structured data, Open Graph images, pages missing from the sitemap, orphan pages no other page links to, noindex conflicts and robots.txt. Pages are ranked by how much fixing them matters, using their views. Pass path for one page in full.",
    inputSchema: obj({
      path: { type: "string", description: "One page, e.g. /products/rcc-roof-mms/" },
      only_issues: { type: "boolean", default: true },
      limit: { type: "integer", minimum: 1, maximum: 300, default: 50 },
    }),
    annotations: ro,
  },
  {
    name: "vrm_search_console",
    title: "Google search performance",
    description: "Google Search Console data: the searches the site appears for, clicks, impressions, click-through rate and average position. Reports: overview, queries, pages, page_queries (the searches one page appears for; needs path), opportunities (searches ranked 4 to 20 worth improving, and top-5 rankings few people click), countries, devices, dates. Data lags about 2 days. Works once a Search Console service account is set up on the server.",
    inputSchema: obj({
      report: { type: "string", enum: GSC_REPORTS, default: "overview" },
      days: { ...days, maximum: 480 },
      path: { type: "string", description: "A page path, for queries or page_queries" },
      limit: { type: "integer", minimum: 1, maximum: 1000, default: 25 },
    }),
    annotations: { ...ro, openWorldHint: true },
  },
];

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function createInsights({ analytics = null, siteRoot = null, siteUrl = "https://vrmstructures.in", gsc: gscSource = null }) {
  // gsc is a Search Console client, or a slot (createSearchConsoleSlot) whose key can change at run time.
  const searchConsole = () => (typeof gscSource?.get === "function" ? gscSource.get() : gscSource);
  function span(a) {
    if (ISO.test(a.from || "") && ISO.test(a.to || "") && a.from <= a.to) {
      const n = Math.round((Date.parse(a.to) - Date.parse(a.from)) / 86_400_000) + 1;
      const prevTo = new Date(Date.parse(a.from) - 86_400_000).toISOString().slice(0, 10);
      const prevFrom = new Date(Date.parse(a.from) - n * 86_400_000).toISOString().slice(0, 10);
      return { from: a.from, to: a.to, prevFrom, prevTo };
    }
    const n = Math.max(1, Math.min(Number(a.days) || 28, 400));
    const to = analytics.day();
    const from = new Date(Date.parse(to) - (n - 1) * 86_400_000).toISOString().slice(0, 10);
    const prevTo = new Date(Date.parse(from) - 86_400_000).toISOString().slice(0, 10);
    const prevFrom = new Date(Date.parse(from) - n * 86_400_000).toISOString().slice(0, 10);
    return { from, to, prevFrom, prevTo };
  }

  async function traffic(days = 28) {
    const map = new Map();
    if (!analytics) return map;
    const s = span({ days });
    const r = report("pages", await analytics.read(s.from, s.to), { limit: 200 });
    for (const p of r.pages) map.set(p.path, { views: p.views, lcp: p.vitals?.lcp?.p75 ?? null });
    return map;
  }

  async function call(name, a) {
    if (name === "vrm_analytics") {
      if (!analytics) return { text: "Analytics are not set up on this server (set CONTENT_DIR or ANALYTICS_DIR, and build the site with the tracker).", isError: true };
      const kind = a.report || "overview";
      if (!REPORTS.includes(kind)) return { text: `report must be one of ${REPORTS.join(", ")}`, isError: true };
      const s = kind === "realtime" ? (() => { const d = analytics.day(); return { from: d, to: d }; })() : span(a);
      const events = await analytics.read(s.from, s.to);
      const prev = kind === "overview" ? await analytics.read(s.prevFrom, s.prevTo) : [];
      const out = { report: kind, from: s.from, to: s.to, ...report(kind, events, { prev, path: a.path, limit: a.limit }) };
      return { text: JSON.stringify(out, null, 2), structured: out };
    }
    if (name === "vrm_seo_audit") {
      if (!siteRoot) return { text: "The SEO check needs SITE_ROOT (the web root) on this server.", isError: true };
      const out = await seoAudit({ siteRoot, siteUrl, traffic: await traffic(), onlyPath: a.path ? normPath(a.path) : undefined, onlyIssues: a.only_issues !== false, limit: a.limit });
      return { text: JSON.stringify(out, null, 2), structured: out };
    }
    if (name === "vrm_search_console") {
      const gsc = searchConsole();
      if (!gsc) return { text: "Search Console is not connected yet. A publisher connects it from their own computer, with no access to the server needed: node content-api/scripts/search-console.mjs connect <service-account-key.json> (it sends the key straight to the API, never through a chat). Then add the service account's email as a user (Restricted is enough) of the vrmstructures.in property in Search Console > Settings > Users and permissions. vrm_analytics and vrm_seo_audit work without it.", isError: true };
      const kind = a.report || "overview";
      if (!GSC_REPORTS.includes(kind)) return { text: `report must be one of ${GSC_REPORTS.join(", ")}`, isError: true };
      const out = { report: kind, ...(await searchConsoleReport(gsc, kind, { days: a.days, path: a.path ? normPath(a.path) : undefined, limit: a.limit, siteUrl })) };
      return { text: JSON.stringify(out, null, 2), structured: out };
    }
    return null;
  }

  return { tools: INSIGHT_TOOLS, call };
}
