// Static pages for published articles, so search engines get real HTML with a 200 status.
//
// The site is a prerendered single-page app on IIS: every page is a file, and an unknown URL gets
// 404.html with a 404 status. A new article therefore needs its own <section>/<id>/index.html in the
// web root. On publish we write one, built from the app shell (404.html) with the article's title,
// description, canonical, Open Graph tags, JSON-LD and body baked in; the app then takes over in
// the browser and reads the same article from /api/content/public/article.
//
// Safety: we only ever write or delete pages that carry GENERATED_MARK. A page from the git repo
// (a prerendered page) is never overwritten, so an id that clashes with an existing page is refused.
// The list of generated pages goes to sitemap-content.xml (listed in robots.txt), never to the repo's
// sitemap.xml, so a git deploy and a publish never edit the same file.
import fs from "node:fs";
import path from "node:path";
import { SECTION } from "./model.mjs";

export const GENERATED_MARK = "<!-- generated-by: vrm-content-api -->";

export const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

function blockHtml(block) {
  const [prefix] = block.match(/^[A-Z]+:/) || [""];
  const body = block.slice(prefix.length);
  switch (prefix) {
    case "HEADING:": return `<h2>${esc(body)}</h2>`;
    case "QUOTE:": return `<blockquote>${esc(body)}</blockquote>`;
    case "IMAGE:": {
      const [src, caption = ""] = body.split("|");
      return `<figure><img src="${esc(src)}" alt="${esc(caption)}" loading="lazy" />${caption ? `<figcaption>${esc(caption)}</figcaption>` : ""}</figure>`;
    }
    case "LIST:":
    case "CHECKLIST:":
      return `<ul>${body.split("||").map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`;
    case "LINK:": {
      const [label, href = "/"] = body.split("|");
      return `<p><a href="${esc(href)}">${esc(label)}</a></p>`;
    }
    default: return `<p>${esc(block)}</p>`;
  }
}

export function articleHtml(shell, a, siteUrl) {
  const url = `${siteUrl}/articles/${a.id}/`;
  const image = a.image ? `${siteUrl}${a.image}` : `${siteUrl}/vrm-logo.png`;
  // The same title, tags and structured data the app's article view sets (src/components/ArticlesPage.tsx),
  // marked data-prerendered so the app removes them when it loads instead of showing them twice
  // (src/main.tsx), exactly as for the prerendered pages.
  const ld = {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    headline: a.title,
    description: a.excerpt,
    image,
    datePublished: a.datePublished,
    ...(a.dateModified ? { dateModified: a.dateModified } : {}),
    author: /team|division|academy/i.test(a.author)
      ? { "@type": "Organization", name: `VRM Structures ${a.author}`, url: siteUrl }
      : { "@type": "Person", name: a.author, jobTitle: a.authorRole },
    publisher: { "@id": "https://vrmstructures.in/#organization" },
    mainEntityOfPage: url,
  };
  const P = 'data-prerendered=""';
  const head = [
    GENERATED_MARK,
    `<meta name="description" content="${esc(a.excerpt)}" ${P} />`,
    `<link rel="canonical" href="${esc(url)}" ${P} />`,
    `<meta property="og:type" content="article" ${P} />`,
    `<meta property="og:title" content="${esc(a.title)}" ${P} />`,
    `<meta property="og:description" content="${esc(a.excerpt)}" ${P} />`,
    `<meta property="og:url" content="${esc(url)}" ${P} />`,
    `<meta property="og:image" content="${esc(image)}" ${P} />`,
    `<meta name="twitter:card" content="summary_large_image" ${P} />`,
    // "<" is escaped so the JSON can never close the script tag.
    `<script type="application/ld+json" ${P}>${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>`,
  ].join("\n  ");
  const body = [
    `<article>`,
    `<nav><a href="/">Home</a> / <a href="/articles/">Articles</a></nav>`,
    `<h1>${esc(a.title)}</h1>`,
    `<p>${esc(a.author)}, ${esc(a.authorRole)} · <time datetime="${esc(a.datePublished)}">${esc(a.datePublished)}</time></p>`,
    a.image ? `<img src="${esc(a.image)}" alt="${esc(a.imageAlt || a.title)}" />` : "",
    ...a.content.map(blockHtml),
    `<p><a href="/quote/">Request a quote</a> · <a href="/contact/">Contact VRM Structures</a></p>`,
    `</article>`,
  ].filter(Boolean).join("\n");

  if (!shell.includes('<div id="root"></div>') || !/<title>[\s\S]*?<\/title>/.test(shell)) {
    throw new Error("404.html is not the app shell (no <title> or empty #root); rebuild the site first");
  }
  return shell
    .replace(/<title>[\s\S]*?<\/title>/, `<title ${P}>${esc(a.title)}</title>\n  ${head}`)
    .replace('<div id="root"></div>', `<div id="root">${body}</div>`);
}

export class SitePublisher {
  /**
   * @param {string} siteRoot the web root (httpdocs): where 404.html and the page folders live
   * @param {string} siteUrl  e.g. https://vrmstructures.in
   */
  constructor(siteRoot, siteUrl) {
    this.root = path.resolve(siteRoot);
    this.siteUrl = siteUrl.replace(/\/+$/, "");
  }

  pagePath(type, id) {
    if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error("invalid id");
    return path.join(this.root, SECTION[type], id, "index.html");
  }

  /** "free" (no page), "ours" (we generated it), or "site" (a page from the repo: never touch). */
  async owner(type, id) {
    try {
      const html = await fs.promises.readFile(this.pagePath(type, id), "utf8");
      return html.includes(GENERATED_MARK) ? "ours" : "site";
    } catch (err) {
      if (err.code === "ENOENT") return "free";
      throw err;
    }
  }

  async writeArticle(article) {
    if ((await this.owner("article", article.id)) === "site") {
      throw new Error(`/articles/${article.id}/ is already a page on the site; choose another id`);
    }
    const shell = await fs.promises.readFile(path.join(this.root, "404.html"), "utf8");
    const target = this.pagePath("article", article.id);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, articleHtml(shell, article, this.siteUrl));
    return `${this.siteUrl}/articles/${article.id}/`;
  }

  async remove(type, id) {
    if ((await this.owner(type, id)) !== "ours") return false;
    const target = this.pagePath(type, id);
    await fs.promises.rm(target);
    await fs.promises.rmdir(path.dirname(target)).catch(() => {});
    return true;
  }

  /**
   * Generated pages embed the app shell, whose script and style names change with every site build.
   * After a deploy replaces 404.html, rebuild every generated page from the new shell, so none of them
   * points at deleted files. Cheap when nothing changed (one stat call). Returns how many were rebuilt.
   */
  async refresh(publishedArticles) {
    const stat = await fs.promises.stat(path.join(this.root, "404.html"));
    const stamp = `${stat.size}:${stat.mtimeMs}`;
    if (stamp === this.shellStamp) return 0;
    let n = 0;
    for (const rec of publishedArticles) {
      if ((await this.owner("article", rec.id)) === "site") continue;
      await this.writeArticle({ ...rec.data, dateModified: rec.updatedAt.slice(0, 10) });
      n += 1;
    }
    await this.writeSitemap(publishedArticles);
    this.shellStamp = stamp;
    return n;
  }

  /** Rewrites sitemap-content.xml from the published records. */
  async writeSitemap(published) {
    const urls = published
      .filter((r) => r.type === "article")
      .map((r) => `  <url><loc>${esc(`${this.siteUrl}/articles/${r.id}/`)}</loc><lastmod>${r.updatedAt.slice(0, 10)}</lastmod></url>`);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}${urls.length ? "\n" : ""}</urlset>\n`;
    await fs.promises.writeFile(path.join(this.root, "sitemap-content.xml"), xml);
  }
}
