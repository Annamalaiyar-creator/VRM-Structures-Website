// First-party analytics for vrmstructures.in: the site reports its own page views, time on page,
// scroll depth, enquiry clicks and real-visitor speed (Core Web Vitals) to POST <base>/collect, and the
// MCP tool vrm_analytics reports on them. No outside service and no cookies.
//
// Privacy: nothing that identifies a person is stored. A visitor is a hash of (IP address, browser,
// a random salt for the day); the salt is deleted the next day, so the hash cannot be traced back
// or linked across days. The IP address itself is never written. Bots are dropped.
//
// Storage: one JSON line per event in <dir>/<YYYY-MM-DD>.jsonl (days in Asia/Kolkata by default),
// kept for 400 days. Fine for this site's traffic (a few thousand events a day); past days are read
// once and cached.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";

const BOT = /bot\b|bot\/|crawl|spider|slurp|bingpreview|facebookexternalhit|embedly|headless|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|python|curl\/|wget|httpclient|java\/|go-http|okhttp|axios|node-fetch|undici|scrapy|semrush|ahrefs|mj12|dataforseo|petalbot|bytespider|gptbot|claudebot|perplexitybot|ccbot|amazonbot|applebot|yandex(bot|images)|baiduspider|duckduckbot|preview/i;

// Order matters: AI assistants before search engines (gemini.google.com is not Google search).
const AI = [["chatgpt.com", "ChatGPT"], ["chat.openai.com", "ChatGPT"], ["perplexity.ai", "Perplexity"], ["claude.ai", "Claude"], ["gemini.google.com", "Gemini"], ["copilot.microsoft.com", "Copilot"], ["deepseek.com", "DeepSeek"], ["meta.ai", "Meta AI"], ["nunna.cyberfreezedev.com", "Nunnarivu"]];
const SEARCH = [["google.", "Google"], ["bing.com", "Bing"], ["duckduckgo.com", "DuckDuckGo"], ["yahoo.", "Yahoo"], ["yandex.", "Yandex"], ["ecosia.org", "Ecosia"], ["baidu.com", "Baidu"], ["search.brave.com", "Brave"], ["startpage.com", "Startpage"]];
const SOCIAL = [["facebook.com", "Facebook"], ["fb.com", "Facebook"], ["instagram.com", "Instagram"], ["linkedin.com", "LinkedIn"], ["lnkd.in", "LinkedIn"], ["t.co", "X"], ["twitter.com", "X"], ["x.com", "X"], ["youtube.com", "YouTube"], ["whatsapp.com", "WhatsApp"], ["wa.me", "WhatsApp"], ["pinterest.", "Pinterest"], ["reddit.com", "Reddit"], ["quora.com", "Quora"], ["indiamart.com", "IndiaMART"], ["justdial.com", "Justdial"]];

const VITALS = {
  lcp: { good: 2500, poor: 4000, unit: "ms", name: "Largest Contentful Paint" },
  inp: { good: 200, poor: 500, unit: "ms", name: "Interaction to Next Paint" },
  cls: { good: 0.1, poor: 0.25, unit: "", name: "Cumulative Layout Shift" },
  fcp: { good: 1800, poor: 3000, unit: "ms", name: "First Contentful Paint" },
  ttfb: { good: 800, poor: 1800, unit: "ms", name: "Time to First Byte" },
};

const SESSION_GAP = 30 * 60 * 1000;
const BOUNCE_MS = 10_000;

const match = (host, table) => table.find(([d]) => host === d || host.endsWith(`.${d}`) || (d.endsWith(".") && (host.startsWith(d) || host.includes(`.${d}`))))?.[1];

/** Where a visit came from: { ch: direct|search|social|ai|referral|email|paid|campaign|internal, src } */
export function classify(referrer, utm, siteHost) {
  const bare = (h) => h.replace(/^www\./, "");
  if (utm?.s) {
    const s = String(utm.s).toLowerCase().slice(0, 60);
    const m = String(utm.m || "").toLowerCase();
    const asHost = s.includes(".") ? s : `${s}.com`;
    const ai = match(asHost, AI);
    const se = match(s.includes(".") ? s : `${s}.`, SEARCH);
    const so = match(asHost, SOCIAL);
    const ch = /cpc|ppc|paid|^ads?$/.test(m) ? "paid" : /e-?mail|newsletter/.test(m) ? "email"
      : ai ? "ai" : se ? "search" : so || /social/.test(m) ? "social" : "campaign";
    return { ch, src: ai || se || so || s };
  }
  let host = "";
  try { host = new URL(referrer).hostname.toLowerCase(); } catch { return { ch: "direct", src: "" }; }
  if (!host) return { ch: "direct", src: "" };
  if (bare(host) === bare(siteHost)) return { ch: "internal", src: "" };
  const ai = match(host, AI);
  if (ai) return { ch: "ai", src: ai };
  const se = match(host, SEARCH);
  if (se) return { ch: "search", src: se };
  const so = match(host, SOCIAL);
  if (so) return { ch: "social", src: so };
  return { ch: "referral", src: bare(host) };
}

export function deviceOf(ua, width) {
  const tablet = /iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua));
  const mobile = /Mobi|iPhone|iPod|Android.*Mobile|Opera Mini|IEMobile/i.test(ua);
  const device = tablet ? "tablet" : mobile || (width && width < 640) ? "mobile" : "desktop";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\/|Opera/.test(ua) ? "Opera" : /SamsungBrowser/.test(ua) ? "Samsung Internet" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Other";
  const os = /Windows/.test(ua) ? "Windows" : /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "Other";
  return { device, browser, os };
}

/** Site paths in one form: lowercase, no query, trailing slash on pages ("/products/rcc-roof-mms/"). */
export function normPath(p) {
  let s = String(p || "/").split(/[?#]/)[0].trim().toLowerCase();
  try { s = decodeURI(s); } catch { /* keep as sent */ }
  if (!s.startsWith("/")) s = `/${s}`;
  s = s.replace(/\/{2,}/g, "/").slice(0, 200);
  if (!s.endsWith("/") && !/\.[a-z0-9]{2,5}$/.test(s)) s += "/";
  return s;
}

const num = (v, max) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v * 1000) / 1000 : undefined);
const str = (v, max = 100) => (typeof v === "string" && v ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : undefined);
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "" && v !== null));

export class AnalyticsStore {
  constructor(dir, { timeZone = "Asia/Kolkata", retentionDays = 400 } = {}) {
    this.dir = path.resolve(dir);
    this.timeZone = timeZone;
    this.retentionDays = retentionDays;
    this.cache = new Map(); // day -> events (past days only)
    this.salts = new Map();
    this.dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  }

  day(ts = Date.now()) { return this.dayFmt.format(new Date(ts)); }

  async salt(day) {
    if (this.salts.has(day)) return this.salts.get(day);
    await fs.promises.mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, `.salt-${day}`);
    let salt;
    try {
      salt = await fs.promises.readFile(file, "utf8");
    } catch {
      salt = randomBytes(24).toString("base64url");
      try { await fs.promises.writeFile(file, salt, { flag: "wx" }); } catch { salt = await fs.promises.readFile(file, "utf8"); }
      // Yesterday's salts go, so old visitor hashes can never be recomputed.
      for (const f of await fs.promises.readdir(this.dir)) {
        if (f.startsWith(".salt-") && f !== `.salt-${day}`) await fs.promises.rm(path.join(this.dir, f), { force: true });
      }
      this.salts.clear();
    }
    this.salts.set(day, salt);
    return salt;
  }

  async append(events, ts = Date.now()) {
    if (!events.length) return;
    const day = this.day(ts);
    await fs.promises.mkdir(this.dir, { recursive: true });
    await fs.promises.appendFile(path.join(this.dir, `${day}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  }

  async readDay(day) {
    const today = this.day();
    if (day !== today && this.cache.has(day)) return this.cache.get(day);
    let text = "";
    try { text = await fs.promises.readFile(path.join(this.dir, `${day}.jsonl`), "utf8"); } catch { /* no data that day */ }
    const events = [];
    for (const line of text.split("\n")) {
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { /* a line cut short by a crash */ }
    }
    if (day !== today) {
      if (this.cache.size > 120) this.cache.delete(this.cache.keys().next().value);
      this.cache.set(day, events);
    }
    return events;
  }

  /** Days from..to inclusive (YYYY-MM-DD). */
  async read(from, to) {
    const out = [];
    for (const d of daysBetween(from, to)) out.push(...(await this.readDay(d)));
    return out;
  }

  async prune() {
    const cutoff = this.day(Date.now() - this.retentionDays * 86_400_000);
    let names = [];
    try { names = await fs.promises.readdir(this.dir); } catch { return 0; }
    let n = 0;
    for (const f of names) {
      if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) { await fs.promises.rm(path.join(this.dir, f), { force: true }); n += 1; }
    }
    return n;
  }
}

export function daysBetween(from, to) {
  const out = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end && out.length < 800) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1); }
  return out;
}

/** Turns a beacon from the site into stored events. Returns how many were kept. */
export async function collect(store, { body, ip, ua, siteHost, now = Date.now() }) {
  if (!ua || BOT.test(ua)) return 0;
  const list = (Array.isArray(body) ? body : [body]).slice(0, 25);
  const day = store.day(now);
  const salt = await store.salt(day);
  const v = createHash("sha256").update(`${salt}|${ip}|${ua}`).digest("base64url").slice(0, 16);
  const out = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const p = normPath(e.p);
    const base = { ts: now, v, p };
    if (e.t === "pv") {
      const { device, browser, os } = deviceOf(ua, num(e.w, 10000));
      const { ch, src } = classify(str(e.r, 500) || "", { s: str(e.us, 80), m: str(e.um, 40) }, siteHost);
      out.push(clean({ ...base, t: "pv", d: device, b: browser, o: os, ch, src, cmp: str(e.uc, 80), med: str(e.um, 40), w: num(e.w, 10000), tz: str(e.tz, 50), l: str(e.l, 20), nf: e.nf === 1 || e.nf === true ? 1 : undefined, ttl: str(e.ttl, 120) }));
    } else if (e.t === "eng") {
      const ms = num(e.ms, 6 * 3600 * 1000);
      if (ms) out.push(clean({ ...base, t: "eng", ms, sc: num(e.sc, 100) }));
    } else if (e.t === "vit") {
      const { device } = deviceOf(ua, num(e.w, 10000));
      const vit = clean({ lcp: num(e.lcp, 120_000), inp: num(e.inp, 60_000), cls: num(e.cls, 50), fcp: num(e.fcp, 120_000), ttfb: num(e.ttfb, 120_000) });
      if (Object.keys(vit).length) out.push({ ...base, t: "vit", d: device, ...vit });
    } else if (e.t === "nf") {
      out.push({ ...base, t: "nf" });
    } else if (e.t === "ev") {
      const n = str(e.n, 40);
      if (n && /^[a-z0-9_]+$/.test(n)) out.push(clean({ ...base, t: "ev", n, m: str(e.m, 30), f: str(e.f, 40), x: str(e.x, 80) }));
    }
  }
  await store.append(out, now);
  return out.length;
}

// ---------------- reports ----------------

const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const change = (now, before) => (before ? Math.round(((now - before) / before) * 1000) / 10 : null);
const top = (map, limit, key = "name") => [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k, n]) => ({ [key]: k, views: n }));
const count = (arr, f) => arr.reduce((m, x) => { const k = f(x); if (k !== undefined && k !== "") m.set(k, (m.get(k) || 0) + 1); return m; }, new Map());

function p75(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * 0.75) - 1)];
}

function vitalsOf(rows) {
  const out = {};
  for (const [k, t] of Object.entries(VITALS)) {
    const vals = rows.map((r) => r[k]).filter((x) => typeof x === "number");
    if (!vals.length) continue;
    const v = p75(vals);
    const good = vals.filter((x) => x <= t.good).length;
    out[k] = { p75: k === "cls" ? Math.round(v * 1000) / 1000 : Math.round(v), rating: v <= t.good ? "good" : v <= t.poor ? "needs improvement" : "poor", goodShare: pct(good, vals.length), samples: vals.length };
  }
  return out;
}

/** Sessions (30 minutes of inactivity ends one) built from page views; leads attached by visitor and time. */
function sessionsOf(events) {
  const byVisitor = new Map();
  for (const e of events) {
    if (e.t !== "pv" && e.t !== "ev" && e.t !== "eng") continue;
    if (!byVisitor.has(e.v)) byVisitor.set(e.v, []);
    byVisitor.get(e.v).push(e);
  }
  const sessions = [];
  for (const list of byVisitor.values()) {
    list.sort((a, b) => a.ts - b.ts);
    let cur = null;
    for (const e of list) {
      // A new session after 30 quiet minutes, or when the visitor comes back from a new outside source
      // (a search, an AI assistant, a campaign link), as GA4 counts them.
      const fresh = e.t === "pv" && !["internal", "direct", undefined].includes(e.ch) && cur && cur.views > 0;
      if (e.t === "pv" && (!cur || e.ts - cur.last > SESSION_GAP || fresh)) {
        cur = { v: e.v, start: e.ts, last: e.ts, landing: e.p, ch: e.ch, src: e.src, d: e.d, views: 0, ms: 0, leads: 0, pages: [] };
        sessions.push(cur);
      }
      if (!cur) continue;
      cur.last = Math.max(cur.last, e.ts);
      if (e.t === "pv") { cur.views += 1; cur.pages.push(e.p); }
      if (e.t === "eng") cur.ms += e.ms;
      if (e.t === "ev" && e.n === "generate_lead") cur.leads += 1;
    }
  }
  for (const s of sessions) s.bounce = s.views === 1 && s.ms < BOUNCE_MS && !s.leads;
  return sessions;
}

function totals(events) {
  const pv = events.filter((e) => e.t === "pv" && !e.nf);
  const sessions = sessionsOf(events.filter((e) => !(e.t === "pv" && e.nf)));
  const eng = events.filter((e) => e.t === "eng");
  const leads = events.filter((e) => e.t === "ev" && e.n === "generate_lead");
  const visitorDays = new Set(pv.map((e) => `${e.v}`)).size; // hashes already differ per day
  const engagedMs = eng.reduce((a, e) => a + e.ms, 0);
  return {
    views: pv.length,
    visitors: visitorDays,
    sessions: sessions.length,
    pagesPerSession: sessions.length ? Math.round((pv.length / sessions.length) * 10) / 10 : 0,
    avgEngagedSecondsPerView: pv.length ? Math.round(engagedMs / pv.length / 1000) : 0,
    bounceRate: pct(sessions.filter((s) => s.bounce).length, sessions.length),
    leads: leads.length,
    sessionsWithLead: sessions.filter((s) => s.leads).length,
    conversionRate: pct(sessions.filter((s) => s.leads).length, sessions.length),
    notFoundViews: events.filter((e) => e.t === "pv" && e.nf).length,
    _sessions: sessions,
    _pv: pv,
  };
}

const strip = ({ _sessions, _pv, ...rest }) => rest;
const NOTE = "Visitors are counted per day without cookies: someone who comes back on another day counts again. Engaged time counts only while the page is visible.";

/** Runs one report over events already loaded. `prev` is the same span just before, for comparisons. */
/** A 404 reported after its page view went out ({ t: "nf" }) turns that view into a 404. */
function markLate404s(events) {
  const keys = new Set(events.filter((e) => e.t === "nf").map((e) => `${e.v}|${e.p}`));
  return keys.size ? events.map((e) => (e.t === "pv" && !e.nf && keys.has(`${e.v}|${e.p}`) ? { ...e, nf: 1 } : e)) : events;
}

export function report(kind, allEvents, { prev: allPrev = [], path: onlyPath, limit = 20, now = Date.now() } = {}) {
  const events = markLate404s(allEvents);
  const prev = markLate404s(allPrev);
  const L = Math.max(1, Math.min(Number(limit) || 20, 200));
  const t = totals(events);

  if (kind === "overview") {
    const before = totals(prev);
    const daily = new Map();
    for (const e of t._pv) {
      const d = new Date(e.ts).toISOString().slice(0, 10);
      daily.set(d, (daily.get(d) || 0) + 1);
    }
    return {
      ...strip(t),
      change: { views: change(t.views, before.views), visitors: change(t.visitors, before.visitors), sessions: change(t.sessions, before.sessions), leads: change(t.leads, before.leads), conversionRate: before.sessions ? Math.round((t.conversionRate - before.conversionRate) * 10) / 10 : null },
      previous: strip(before),
      topPages: top(count(t._pv, (e) => e.p), 10, "path"),
      channels: top(count(t._sessions, (s) => s.ch), 10, "channel").map((r) => ({ channel: r.channel, sessions: r.views })),
      devices: top(count(t._sessions, (s) => s.d), 5, "device").map((r) => ({ device: r.device, sessions: r.views })),
      dailyViews: [...daily.entries()].sort().map(([day, views]) => ({ day, views })),
      vitals: vitalsOf(events.filter((e) => e.t === "vit")),
      note: NOTE,
    };
  }

  if (kind === "pages" || kind === "page") {
    const rows = new Map();
    const row = (p) => {
      if (!rows.has(p)) rows.set(p, { path: p, views: 0, visitors: new Set(), entrances: 0, exits: 0, ms: 0, scroll: [], leads: 0, bounces: 0, vit: [], title: "" });
      return rows.get(p);
    };
    for (const e of t._pv) { const r = row(e.p); r.views += 1; r.visitors.add(e.v); if (e.ttl) r.title = e.ttl; }
    const notFound = new Set(events.filter((e) => e.t === "pv" && e.nf).map((e) => e.p));
    for (const e of events) {
      if (e.t === "eng" && !notFound.has(e.p)) { const r = row(e.p); r.ms += e.ms; if (typeof e.sc === "number") r.scroll.push(e.sc); }
      if (e.t === "ev" && e.n === "generate_lead") row(e.p).leads += 1;
      if (e.t === "vit") row(e.p).vit.push(e);
    }
    for (const s of t._sessions) {
      row(s.landing).entrances += 1;
      if (s.bounce) row(s.landing).bounces += 1;
      if (s.pages.length) row(s.pages.at(-1)).exits += 1;
    }
    const shaped = [...rows.values()].filter((r) => r.views || r.leads).map((r) => ({
      path: r.path,
      ...(r.title ? { title: r.title } : {}),
      views: r.views,
      visitors: r.visitors.size,
      entrances: r.entrances,
      bounceRate: pct(r.bounces, r.entrances),
      exitRate: pct(r.exits, r.views),
      avgEngagedSeconds: r.views ? Math.round(r.ms / r.views / 1000) : 0,
      avgScrollPercent: r.scroll.length ? Math.round(r.scroll.reduce((a, b) => a + b, 0) / r.scroll.length) : null,
      leads: r.leads,
      leadRate: pct(r.leads, r.views),
      vitals: vitalsOf(r.vit),
    }));
    if (kind === "page") {
      const p = normPath(onlyPath || "/");
      const one = shaped.find((r) => r.path === p) || { path: p, views: 0 };
      const pv = t._pv.filter((e) => e.p === p);
      const daily = new Map();
      for (const e of pv) { const d = new Date(e.ts).toISOString().slice(0, 10); daily.set(d, (daily.get(d) || 0) + 1); }
      const cameFrom = new Map();
      for (const s of t._sessions) {
        const i = s.pages.indexOf(p);
        if (i > 0) cameFrom.set(s.pages[i - 1], (cameFrom.get(s.pages[i - 1]) || 0) + 1);
        if (i === 0) cameFrom.set(`(entered from ${s.ch}${s.src ? `: ${s.src}` : ""})`, (cameFrom.get(`(entered from ${s.ch}${s.src ? `: ${s.src}` : ""})`) || 0) + 1);
      }
      const wentTo = new Map();
      for (const s of t._sessions) {
        const i = s.pages.indexOf(p);
        if (i >= 0 && i < s.pages.length - 1) wentTo.set(s.pages[i + 1], (wentTo.get(s.pages[i + 1]) || 0) + 1);
      }
      return {
        ...one,
        devices: top(count(pv, (e) => e.d), 5, "device"),
        dailyViews: [...daily.entries()].sort().map(([day, views]) => ({ day, views })),
        cameFrom: top(cameFrom, L, "from"),
        wentTo: top(wentTo, L, "to"),
        leadsByMethod: top(count(events.filter((e) => e.t === "ev" && e.n === "generate_lead" && e.p === p), (e) => e.m || e.f || "other"), 10, "method").map((r) => ({ method: r.method, leads: r.views })),
      };
    }
    const filtered = onlyPath ? shaped.filter((r) => r.path.startsWith(normPath(onlyPath).replace(/\/$/, ""))) : shaped;
    return { pages: filtered.sort((a, b) => b.views - a.views).slice(0, L), totalPages: filtered.length, note: NOTE };
  }

  if (kind === "sources") {
    const bySource = new Map();
    for (const s of t._sessions) {
      const k = `${s.ch}|${s.src || ""}`;
      if (!bySource.has(k)) bySource.set(k, { channel: s.ch, source: s.src || "(none)", sessions: 0, views: 0, leads: 0, bounces: 0, landings: new Map() });
      const r = bySource.get(k);
      r.sessions += 1; r.views += s.views; r.leads += s.leads ? 1 : 0; r.bounces += s.bounce ? 1 : 0;
      r.landings.set(s.landing, (r.landings.get(s.landing) || 0) + 1);
    }
    const campaigns = count(t._pv.filter((e) => e.cmp), (e) => `${e.src || ""} / ${e.med || ""} / ${e.cmp}`);
    return {
      channels: top(count(t._sessions, (s) => s.ch), 12, "channel").map((r) => ({ channel: r.channel, sessions: r.views, share: pct(r.views, t.sessions) })),
      sources: [...bySource.values()].sort((a, b) => b.sessions - a.sessions).slice(0, L).map((r) => ({
        channel: r.channel, source: r.source, sessions: r.sessions, views: r.views, bounceRate: pct(r.bounces, r.sessions), sessionsWithLead: r.leads, conversionRate: pct(r.leads, r.sessions),
        topLandingPages: top(r.landings, 3, "path").map((x) => ({ path: x.path, sessions: x.views })),
      })),
      aiAssistants: top(count(t._sessions.filter((s) => s.ch === "ai"), (s) => s.src), 10, "assistant").map((r) => ({ assistant: r.assistant, sessions: r.views })),
      campaigns: top(campaigns, L, "campaign").map((r) => ({ campaign: r.campaign, views: r.views })),
    };
  }

  if (kind === "performance") {
    const vit = events.filter((e) => e.t === "vit");
    const byPage = new Map();
    for (const e of vit) { if (!byPage.has(e.p)) byPage.set(e.p, []); byPage.get(e.p).push(e); }
    const pages = [...byPage.entries()].map(([p, rows]) => ({ path: p, samples: rows.length, ...vitalsOf(rows) }))
      .sort((a, b) => (b.lcp?.p75 || 0) - (a.lcp?.p75 || 0)).slice(0, L);
    return {
      site: vitalsOf(vit),
      mobile: vitalsOf(vit.filter((e) => e.d === "mobile")),
      desktop: vitalsOf(vit.filter((e) => e.d === "desktop")),
      slowestPages: pages,
      thresholds: Object.fromEntries(Object.entries(VITALS).map(([k, v]) => [k, { name: v.name, good: `<= ${v.good}${v.unit}`, poor: `> ${v.poor}${v.unit}` }])),
      note: "75th percentile of real visits, as Google measures Core Web Vitals. Measured once per visit, on the page the visitor landed on.",
    };
  }

  if (kind === "leads") {
    const ev = events.filter((e) => e.t === "ev");
    const leads = ev.filter((e) => e.n === "generate_lead");
    return {
      leads: leads.length,
      conversionRate: t.conversionRate,
      byMethod: top(count(leads, (e) => e.m || "form"), 10, "method").map((r) => ({ method: r.method, leads: r.views })),
      byForm: top(count(leads.filter((e) => e.f), (e) => e.f), 10, "form").map((r) => ({ form: r.form, leads: r.views })),
      byPage: top(count(leads, (e) => e.p), L, "path").map((r) => ({ path: r.path, leads: r.views })),
      byChannel: top(count(t._sessions.filter((s) => s.leads), (s) => s.ch), 10, "channel").map((r) => ({ channel: r.channel, sessionsWithLead: r.views })),
      otherEvents: top(count(ev.filter((e) => e.n !== "generate_lead"), (e) => e.n), 20, "event").map((r) => ({ event: r.event, count: r.views })),
    };
  }

  if (kind === "not_found") {
    const nf = events.filter((e) => e.t === "pv" && e.nf);
    const rows = new Map();
    for (const e of nf) {
      if (!rows.has(e.p)) rows.set(e.p, { path: e.p, views: 0, from: new Map() });
      const r = rows.get(e.p);
      r.views += 1;
      const from = e.ch === "internal" ? "a link on this site" : e.src || e.ch;
      r.from.set(from, (r.from.get(from) || 0) + 1);
    }
    return {
      notFoundViews: nf.length,
      pages: [...rows.values()].sort((a, b) => b.views - a.views).slice(0, L).map((r) => ({ path: r.path, views: r.views, from: top(r.from, 3, "source").map((x) => x.source) })),
      note: "Addresses visitors reached that do not exist. Each is a candidate for a 301 redirect (web.config and src/data/legacyRedirects.json).",
    };
  }

  if (kind === "realtime") {
    const recent = events.filter((e) => e.t === "pv" && now - e.ts <= 30 * 60 * 1000);
    return {
      activeVisitorsLast30Minutes: new Set(recent.map((e) => e.v)).size,
      viewsLast30Minutes: recent.length,
      pages: top(count(recent, (e) => e.p), L, "path"),
      sources: top(count(recent.filter((e) => e.ch !== "internal"), (e) => e.src || e.ch), 10, "source"),
    };
  }

  if (kind === "audience") {
    return {
      devices: top(count(t._sessions, (s) => s.d), 5, "device").map((r) => ({ device: r.device, sessions: r.views })),
      browsers: top(count(t._pv, (e) => e.b), 8, "browser"),
      os: top(count(t._pv, (e) => e.o), 8, "os"),
      timeZones: top(count(t._pv, (e) => e.tz), 10, "timeZone"),
      languages: top(count(t._pv, (e) => e.l), 10, "language"),
      screenWidths: top(count(t._pv, (e) => (e.w ? (e.w < 400 ? "< 400" : e.w < 768 ? "400-767" : e.w < 1280 ? "768-1279" : "1280+") : undefined)), 4, "width"),
      note: "Time zone and language stand in for location; no IP address or location is stored.",
    };
  }

  throw new Error(`unknown report ${kind}`);
}

export const REPORTS = ["overview", "pages", "page", "sources", "performance", "leads", "not_found", "audience", "realtime"];
