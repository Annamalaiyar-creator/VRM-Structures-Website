// Content types, their fields, and the checks every record must pass before it can be published.
// The article shape matches src/components/ArticlesPage.tsx (interface Article), so a published
// article renders on the site with no change to the page code.

export const TYPES = ["article", "product", "download"];
export const STATUSES = ["draft", "in_review", "published", "archived"];
/** Where each type lives on the site. */
export const SECTION = { article: "articles", product: "products", download: "downloads" };

export const ARTICLE_CATEGORIES = ["Engineering", "Installation", "Materials", "Policy", "Company", "Products"];
export const DOWNLOAD_CATEGORIES = ["Brochures", "Datasheets", "Solar Panels", "Inverters", "Certificates"];

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BLOCK_PREFIXES = ["HEADING:", "IMAGE:", "LIST:", "CHECKLIST:", "QUOTE:", "LINK:"];

export function slugify(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
}

const str = (v) => (typeof v === "string" ? v.trim() : "");
const isSiteUrl = (u) => typeof u === "string" && (u.startsWith("/") && !u.startsWith("//"));
const isHttpsUrl = (u) => { try { return new URL(u).protocol === "https:"; } catch { return false; } };

/** Keep only known fields, trimmed, so a record never carries stray data onto the site. */
export function normalize(type, input) {
  const r = input && typeof input === "object" ? input : {};
  if (type === "article") {
    const content = Array.isArray(r.content) ? r.content.map((b) => String(b ?? "").trim()).filter(Boolean) : [];
    const words = content.join(" ").split(/\s+/).filter(Boolean).length;
    return {
      id: str(r.id) || slugify(r.title),
      title: str(r.title),
      category: str(r.category) || "Engineering",
      excerpt: str(r.excerpt),
      content,
      datePublished: str(r.datePublished),
      author: str(r.author) || "VRM Structures",
      authorRole: str(r.authorRole) || "Engineering Team, VRM Structures",
      authorAvatar: str(r.authorAvatar) || "/vrm-logo.png",
      image: str(r.image),
      imageAlt: str(r.imageAlt),
      readTime: `${Math.max(1, Math.round(words / 200))} Min Read`,
      linkedinUrl: str(r.linkedinUrl) || undefined,
    };
  }
  if (type === "product") {
    const list = (v) => (Array.isArray(v) ? v.map((x) => str(x)).filter(Boolean) : []);
    const specs = Array.isArray(r.specs)
      ? r.specs.map((s) => ({ name: str(s?.name), value: str(s?.value) })).filter((s) => s.name && s.value)
      : [];
    return {
      id: str(r.id) || slugify(r.title),
      title: str(r.title),
      subtitle: str(r.subtitle),
      summary: str(r.summary),
      description: Array.isArray(r.description) ? list(r.description) : list([r.description]),
      specs,
      standards: list(r.standards),
      applications: list(r.applications),
      moq: str(r.moq),
      warranty: str(r.warranty),
      leadTime: str(r.leadTime),
      image: str(r.image),
      imageAlt: str(r.imageAlt),
      datasheetId: str(r.datasheetId),
    };
  }
  if (type === "download") {
    return {
      id: str(r.id) || slugify(r.title),
      title: str(r.title),
      category: str(r.category) || "Datasheets",
      description: str(r.description),
      pdfUrl: str(r.pdfUrl),
      fileSize: str(r.fileSize),
      format: "PDF",
      badge: str(r.badge) || str(r.category) || "Datasheet",
      overview: str(r.overview),
      thirdParty: r.thirdParty === true,
    };
  }
  throw new Error(`Unknown type: ${type}`);
}

/**
 * Every check the site applies. Returns { blockers, warnings }.
 * Blockers stop publishing (a draft can still be saved with them); warnings are advice.
 */
export function check(type, rec) {
  const blockers = [];
  const warnings = [];
  const need = (cond, msg) => { if (!cond) blockers.push(msg); };
  const advise = (cond, msg) => { if (!cond) warnings.push(msg); };

  need(SLUG.test(rec.id || ""), "id must be lowercase words joined by hyphens, e.g. rcc-roof-tilt-guide");
  need(rec.id.length <= 80, "id must be 80 characters or fewer");
  need(rec.title.length >= 10, "title is too short (10 characters minimum)");
  need(rec.title.length <= 110, "title is too long (110 characters maximum)");

  if (type === "article") {
    need(ARTICLE_CATEGORIES.includes(rec.category), `category must be one of: ${ARTICLE_CATEGORIES.join(", ")}`);
    need(rec.excerpt.length >= 70 && rec.excerpt.length <= 300, "excerpt must be 70 to 300 characters (it becomes the Google description)");
    const words = rec.content.join(" ").split(/\s+/).filter(Boolean).length;
    need(words >= 300, `content has ${words} words; an article needs at least 300`);
    need(rec.content.some((b) => b.startsWith("HEADING:")), "content needs at least one HEADING: block");
    need(ISO_DATE.test(rec.datePublished), "datePublished must be YYYY-MM-DD");
    if (ISO_DATE.test(rec.datePublished)) {
      need(rec.datePublished <= new Date().toISOString().slice(0, 10), "datePublished cannot be in the future");
    }
    need(!rec.image || isSiteUrl(rec.image), "image must be a path on this site (upload it with vrm_upload_file first)");
    advise(!!rec.image, "no cover image: articles with a picture get more clicks");
    advise(!rec.image || rec.imageAlt.length >= 10, "add imageAlt: one line on what the picture shows");
    for (const block of rec.content) {
      if (block.startsWith("IMAGE:")) {
        const url = block.slice(6).split("|")[0];
        need(isSiteUrl(url), `IMAGE block must use a path on this site: ${url.slice(0, 60)}`);
      }
      if (block.startsWith("LINK:")) {
        const url = block.slice(5).split("|")[1] || "";
        need(isSiteUrl(url) || isHttpsUrl(url), `LINK block needs "label|url" with an https or site path: ${block.slice(0, 60)}`);
      }
      const prefix = block.match(/^[A-Z]+:/)?.[0];
      advise(!prefix || BLOCK_PREFIXES.includes(prefix), `unknown block type ${prefix}; it will show as a paragraph`);
    }
    advise(rec.content.some((b) => /\/(products|quote|contact)\//.test(b)), "link to a product page, /quote/ or /contact/ so readers can act");
  }

  if (type === "product") {
    need(rec.summary.length >= 70 && rec.summary.length <= 300, "summary must be 70 to 300 characters (it becomes the Google description)");
    need(rec.description.join(" ").split(/\s+/).filter(Boolean).length >= 120, "description needs at least 120 words in total");
    need(rec.specs.length >= 3, "add at least 3 specs ({ name, value })");
    need(!rec.image || isSiteUrl(rec.image), "image must be a path on this site (upload it with vrm_upload_file first)");
    advise(!!rec.image, "no product image");
    advise(!!(rec.moq && rec.warranty && rec.leadTime), "MOQ, warranty and lead time answer the first questions buyers ask; add them once VRM confirms them");
  }

  if (type === "download") {
    need(DOWNLOAD_CATEGORIES.includes(rec.category), `category must be one of: ${DOWNLOAD_CATEGORIES.join(", ")}`);
    need(rec.description.length >= 70 && rec.description.length <= 300, "description must be 70 to 300 characters");
    need(isSiteUrl(rec.pdfUrl) && rec.pdfUrl.toLowerCase().endsWith(".pdf"), "pdfUrl must be a .pdf path on this site (upload it with vrm_upload_file first)");
    need(/^\d+(\.\d+)?\s?(KB|MB)$/.test(rec.fileSize), "fileSize like \"2.4 MB\"");
    advise(rec.overview.split(/\s+/).filter(Boolean).length >= 120, "an overview of 120+ words (what is in the PDF, who it is for) helps the page rank");
  }

  // Claims VRM must confirm before they go public.
  const text = JSON.stringify(rec);
  if (/₹|\bRs\.?\s?\d|\bINR\s?\d|per\s?(kg|kw|watt)\b.*\d/i.test(text)) {
    warnings.push("mentions a price: VRM must approve prices before publishing");
  }
  if (/\bISO\s?\d{4,5}|\bBIS\b|certified/i.test(text)) {
    warnings.push("mentions a certification: confirm VRM holds it");
  }
  return { blockers, warnings };
}
