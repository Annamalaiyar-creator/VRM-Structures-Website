/**
 * The site's own analytics, reported to the content API (content-api/src/analytics.mjs) so the team
 * can read them through the MCP tools without relying on outside services. Sends, without cookies:
 *   - a page view per page (with where the visit came from and any utm_ tags on the landing page),
 *   - time the page was actually visible and how far down it was scrolled,
 *   - enquiry clicks and form hand-offs (the same events as GA4's generate_lead),
 *   - real-visitor speed for the landing page (Core Web Vitals: LCP, INP, CLS, FCP, TTFB),
 *   - visits to addresses that don't exist (from the 404 page).
 * Runs only on the live site (or with localStorage "vrm-stats-debug" = "1"). Every send is a beacon,
 * so it never slows a page down or blocks leaving it.
 */
import { CONTENT_API_BASE } from "./contentApi";

type Event = Record<string, unknown>;

let started = false;
let current = "";
let visibleSince = 0;
let visibleMs = 0;
let maxScroll = 0;
let pending: Event | null = null;
let pendingTimer = 0;
let vitalsSent = false;
let landingPath = "";
const vitals: Record<string, number> = {};

function send(events: Event[]) {
  if (!events.length) return;
  const url = `${CONTENT_API_BASE}/collect`;
  const body = JSON.stringify(events);
  try {
    // text/plain needs no CORS preflight, and a beacon survives the page closing.
    if (navigator.sendBeacon?.(url, new Blob([body], { type: "text/plain" }))) return;
  } catch { /* fall through */ }
  fetch(url, { method: "POST", body, keepalive: true, headers: { "Content-Type": "text/plain" } }).catch(() => undefined);
}

const pathNow = () => window.location.pathname;

function scrollPercent() {
  const doc = document.documentElement;
  const seen = window.scrollY + window.innerHeight;
  return doc.scrollHeight > 0 ? Math.min(100, Math.round((seen / doc.scrollHeight) * 100)) : 100;
}

function flushPending() {
  if (pendingTimer) window.clearTimeout(pendingTimer);
  pendingTimer = 0;
  if (!pending) return;
  // The page title is set after the page renders; take it as late as possible.
  pending.ttl = document.title.slice(0, 120);
  send([pending]);
  pending = null;
}

/** Time visible and scroll depth of the page being left (or hidden). */
function engagement(): Event | null {
  if (visibleSince) {
    visibleMs += Date.now() - visibleSince;
    visibleSince = document.visibilityState === "visible" ? Date.now() : 0;
  }
  const ms = visibleMs;
  visibleMs = 0;
  return ms > 0 && current ? { t: "eng", p: current, ms, sc: maxScroll } : null;
}

function pageView(path: string, first: boolean) {
  const out: Event[] = [];
  const eng = engagement();
  if (eng) out.push(eng);
  flushPending();
  send(out);

  const previous = current;
  current = path;
  maxScroll = scrollPercent();
  visibleSince = document.visibilityState === "visible" ? Date.now() : 0;
  const params = new URLSearchParams(window.location.search);
  pending = {
    t: "pv",
    p: path,
    r: first ? document.referrer : `${window.location.origin}${previous}`,
    ...(first && params.get("utm_source") ? { us: params.get("utm_source"), um: params.get("utm_medium") || "", uc: params.get("utm_campaign") || "" } : {}),
    w: window.innerWidth,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
    l: navigator.language || "",
  };
  pendingTimer = window.setTimeout(flushPending, 1200);
}

function onRouteChange(method: "pushState" | "replaceState" | "popstate") {
  if (!landingPath) return; // the first page view has not been taken yet; it will use the final address
  const path = pathNow();
  if (path === current) return;
  // The router correcting the address of the page just opened (a trailing slash, an old URL): same view.
  if (method === "replaceState" && pending && pending.p === current) {
    pending.p = path;
    current = path;
    return;
  }
  pageView(path, false);
}

function sendVitals() {
  if (vitalsSent || !Object.keys(vitals).length) return;
  vitalsSent = true;
  send([{ t: "vit", p: landingPath, w: window.innerWidth, ...vitals }]);
}

function observeVitals() {
  const observe = (type: string, cb: (entries: PerformanceEntry[]) => void, extra: Record<string, unknown> = {}) => {
    try {
      new PerformanceObserver((list) => cb(list.getEntries())).observe({ type, buffered: true, ...extra } as PerformanceObserverInit);
    } catch { /* not supported in this browser */ }
  };
  observe("largest-contentful-paint", (entries) => {
    const last = entries.at(-1);
    if (last) vitals.lcp = Math.round(last.startTime);
  });
  observe("paint", (entries) => {
    for (const e of entries) if (e.name === "first-contentful-paint") vitals.fcp = Math.round(e.startTime);
  });
  // CLS: the largest burst of shifts (shifts less than 1 s apart, within 5 s), as Chrome defines it.
  let windowValue = 0;
  let windowStart = 0;
  let windowLast = 0;
  observe("layout-shift", (entries) => {
    for (const e of entries as (PerformanceEntry & { value: number; hadRecentInput: boolean })[]) {
      if (e.hadRecentInput) continue;
      if (windowValue && e.startTime - windowLast < 1000 && e.startTime - windowStart < 5000) windowValue += e.value;
      else { windowValue = e.value; windowStart = e.startTime; }
      windowLast = e.startTime;
      vitals.cls = Math.max(vitals.cls || 0, Math.round(windowValue * 1000) / 1000);
    }
  });
  // INP: the slowest interaction (close to Chrome's figure for visits with fewer than 50 interactions).
  observe("event", (entries) => {
    for (const e of entries as (PerformanceEntry & { interactionId?: number })[]) {
      if (e.interactionId) vitals.inp = Math.max(vitals.inp || 0, Math.round(e.duration));
    }
  }, { durationThreshold: 40 });
  const nav = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (nav && nav.responseStart > 0) vitals.ttfb = Math.round(nav.responseStart);
}

/** Records an event (e.g. generate_lead) against the current page. */
export function trackSiteEvent(name: string, params: Record<string, unknown> = {}) {
  if (!started) return;
  const s = (v: unknown) => (typeof v === "string" ? v : undefined);
  send([{ t: "ev", n: name, p: current || pathNow(), m: s(params.method), f: s(params.form_name), x: s(params.link_text) }]);
}

/** Called by the 404 page: the visit was to an address that does not exist. */
export function markNotFound() {
  if (!started) return;
  if (pending) {
    pending.nf = 1;
    pending.p = pathNow();
  } else {
    // The page view already went out (a slow phone): mark it, so it is counted as a 404, not a page.
    send([{ t: "nf", p: pathNow() }]);
  }
}

export function initSiteStats() {
  if (started || typeof window === "undefined") return;
  let debug = false;
  try { debug = window.localStorage.getItem("vrm-stats-debug") === "1"; } catch { /* storage blocked */ }
  if (!debug && !/(^|\.)vrmstructures\.in$/i.test(window.location.hostname)) return;
  started = true;

  observeVitals();
  // In-app page changes: the router uses pushState / replaceState (src/lib/router.ts).
  for (const method of ["pushState", "replaceState"] as const) {
    const original = window.history[method].bind(window.history);
    window.history[method] = (...args: Parameters<History["pushState"]>) => {
      original(...args);
      window.setTimeout(() => onRouteChange(method), 0);
    };
  }
  window.addEventListener("popstate", () => window.setTimeout(() => onRouteChange("popstate"), 0));
  window.addEventListener("scroll", () => { if (current) maxScroll = Math.max(maxScroll, scrollPercent()); }, { passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      const eng = engagement();
      flushPending();
      if (eng) send([eng]);
      sendVitals();
    } else {
      visibleSince = Date.now();
    }
  });
  window.addEventListener("pagehide", () => {
    const eng = engagement();
    flushPending();
    if (eng) send([eng]);
    sendVitals();
  });

  // The first page view waits for the router to settle the address (legacy redirects replace it).
  const first = () => {
    landingPath = pathNow();
    pageView(landingPath, true);
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => window.setTimeout(first, 0), { once: true });
  else window.setTimeout(first, 0);
}
