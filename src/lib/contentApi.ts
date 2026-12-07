/// <reference types="vite/client" />
/**
 * Published content from the content API (content-api/ in this repo), merged into the pages that
 * list it. The API runs on the hosting next to the site; until it is set up, these calls fail
 * quietly and the pages show the content built into the site.
 *
 * Base URL: VITE_CONTENT_API at build time (e.g. https://content.vrmstructures.in/api/content when the
 * API runs on a subdomain), otherwise /api/content on the same domain.
 */
export const CONTENT_API_BASE = (import.meta.env.VITE_CONTENT_API as string | undefined)?.replace(/\/+$/, "") || "/api/content";
const BASE = CONTENT_API_BASE;

export async function publishedContent<T>(type: "article" | "product" | "download"): Promise<T[]> {
  try {
    const res = await fetch(`${BASE}/public/${type}`, { headers: { Accept: "application/json" } });
    if (!res.ok || !(res.headers.get("content-type") || "").includes("application/json")) return [];
    const data = await res.json();
    return Array.isArray(data) ? (data as T[]) : [];
  } catch {
    return [];
  }
}
