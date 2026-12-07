// MCP server (Streamable HTTP, stateless JSON-RPC 2.0) with the tools an editor or an assistant uses to
// add content to vrmstructures.in. Typical run:
//   vrm_guide -> vrm_list (avoid duplicates) -> vrm_upload_file (cover image) -> vrm_check -> vrm_save
//   (submit_for_review) -> a publisher reviews -> vrm_set_status published
// Nothing a writer saves goes live: only a publisher can publish, and publishing re-runs every check.
import { TYPES, STATUSES, ARTICLE_CATEGORIES, DOWNLOAD_CATEGORIES, normalize, check, slugify } from "./model.mjs";
import { saveUpload } from "./uploads.mjs";

const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const obj = (properties, required = []) => ({ type: "object", properties, ...(required.length ? { required } : {}) });
const typeArg = { type: "string", enum: TYPES, description: "article (the Articles section), product (a product page) or download (a brochure or datasheet)" };
const recordArg = { type: "object", description: "The record. Call vrm_guide for the fields of each type." };

export const TOOLS = [
  { name: "vrm_guide", title: "How to write for vrmstructures.in", description: "Call first. The fields of each content type, the article block format, the review workflow, and the rules (no invented facts, prices or certifications).", inputSchema: obj({}), annotations: { readOnlyHint: true } },
  { name: "vrm_list", title: "List content", description: "Records of one type with their status (draft, in_review, published, archived), newest first. Check here before writing, to avoid duplicates.", inputSchema: obj({ type: typeArg, status: { type: "string", enum: STATUSES } }, ["type"]), annotations: { readOnlyHint: true } },
  { name: "vrm_get", title: "Get one record", description: "One record with its status, revision, who changed it last and the review note.", inputSchema: obj({ type: typeArg, id: { type: "string" } }, ["type", "id"]), annotations: { readOnlyHint: true } },
  { name: "vrm_check", title: "Check a record (saves nothing)", description: "Runs every check publishing applies. Blockers must be fixed before publishing; warnings are advice (and flag prices or certifications VRM must confirm).", inputSchema: obj({ type: typeArg, record: recordArg }, ["type", "record"]), annotations: { readOnlyHint: true } },
  { name: "vrm_save", title: "Save a draft", description: "Saves the record as a draft, or submits it for review with submit_for_review. It does not go live. Saving an existing id updates it; a published record can only be changed by a publisher, and the change must pass every check.", inputSchema: obj({ type: typeArg, record: recordArg, submit_for_review: { type: "boolean", default: false } }, ["type", "record"]), annotations: { destructiveHint: false, idempotentHint: true } },
  { name: "vrm_set_status", title: "Publish, unpublish or archive (publisher)", description: "Changes a record's status. published re-runs the checks and, for an article, writes its page and updates sitemap-content.xml. Moving a published record to draft or archived takes its page down.", inputSchema: obj({ type: typeArg, id: { type: "string" }, status: { type: "string", enum: STATUSES }, note: { type: "string", description: "Review note, shown to the writer" } }, ["type", "id", "status"]) },
  { name: "vrm_upload_file", title: "Upload an image or PDF", description: "Stores a PNG, JPEG or WebP image (5 MB max) or a PDF (15 MB max) on the site and returns its URL, for an article image, a product image or a download's pdfUrl. Send the file as base64.", inputSchema: obj({ filename: { type: "string", description: "Used to name the file, e.g. rcc-elevated-structure.jpg" }, data_base64: { type: "string" } }, ["filename", "data_base64"]), annotations: { destructiveHint: false } },
];

export const GUIDE = `# Writing for vrmstructures.in

VRM Structures India Private Limited (Puzhal, Chennai) manufactures solar module mounting structures. Readers are EPC companies, solar installers and dealers. Write for an engineer buying structures: specific, practical, metric units, Indian standards (IS 875, IS 2062, IS 2629, IS 4923, IS 733).

## Rules
- Use only facts VRM has published (the brochure, the existing site) or that you can cite. Never invent capacities, projects, clients, prices or certifications. vrm_check flags prices and certifications: VRM confirms those before anything is published.
- One topic per article; no duplicates (vrm_list first).
- Plain, confident language. No hype words, no emoji.
- Everything you save is a draft until a publisher (a website admin, or someone with a publisher key) publishes it.

## Measuring and improving
- vrm_analytics: the site's own visitor data (traffic, sources including AI assistants, engagement, leads, real-visitor speed, broken links visitors hit).
- vrm_seo_audit: what to fix on each page, ranked by traffic.
- vrm_search_console: Google searches the site appears for and its positions (when connected).
Before writing, check which topics bring visitors and leads, and which searches rank 4 to 20 (vrm_search_console report opportunities): those are the articles worth writing or improving.

## Workflow
1. vrm_list for the type, to see what exists.
2. vrm_upload_file for any picture or PDF; use the returned URL.
3. vrm_check until there are no blockers.
4. vrm_save with submit_for_review: true. Tell the user it is "submitted for review", not "published".

## article
- id: lowercase-hyphen slug (default from the title); becomes /articles/<id>/
- title: 10 to 110 characters, the question or claim the article answers
- category: ${ARTICLE_CATEGORIES.join(", ")}
- excerpt: 70 to 300 characters; becomes the Google description
- datePublished: YYYY-MM-DD, not in the future
- author, authorRole: default "Engineering Team" / "VRM Structures" (a named author: their name and role)
- image (+ imageAlt): a site path from vrm_upload_file; landscape, at least 1200 px wide (16:9 is best: it is shown wide and cropped)
- content: array of blocks, 300 words minimum, at least one HEADING:
    "HEADING:<text>"                 section heading
    "<text>"                         paragraph
    "LIST:<a>||<b>||<c>"             bulleted list
    "CHECKLIST:<a>||<b>"             list with check marks
    "QUOTE:<text>"                   highlighted question or pull quote
    "IMAGE:<site path>|<caption>"    image
    "LINK:<label>|<url>"             button link; link a product page (/products/...), /quote/ or /contact/

## product
- id, title, subtitle, summary (70 to 300 characters)
- description: array of paragraphs, 120 words minimum in total
- specs: [{ name, value }], at least 3 (material grade, coating, wind speed, ...)
- standards, applications: arrays of strings
- moq, warranty, leadTime: only as VRM states them
- image (+ imageAlt), datasheetId (id of a download)

## download
- id, title, category (${DOWNLOAD_CATEGORIES.join(", ")})
- description: 70 to 300 characters
- pdfUrl: site path from vrm_upload_file; fileSize like "2.4 MB" (vrm_upload_file returns it)
- overview: what is in the PDF and who it is for, 120+ words
- thirdParty: true for another maker's datasheet (kept out of search results)
`;

const json = (v) => JSON.stringify(v, null, 2);

export function createMcp({ store, publisher, uploads, audit, insights = null }) {
  const tools = [...TOOLS, ...(insights?.tools || [])];
  const fail = (msg) => ({ text: msg, isError: true });

  async function republishSitemap() {
    if (!publisher) return;
    await publisher.writeSitemap(await store.list("article", { status: "published" }));
  }

  async function callTool(user, name, a) {
    if (insights) {
      const r = await insights.call(name, a);
      if (r) return r;
    }
    const type = a.type;
    if (["vrm_list", "vrm_get", "vrm_check", "vrm_save", "vrm_set_status"].includes(name) && !TYPES.includes(type)) {
      return fail(`type must be one of ${TYPES.join(", ")}`);
    }
    switch (name) {
      case "vrm_guide":
        return { text: GUIDE };

      case "vrm_list": {
        const rows = await store.list(type, { status: a.status });
        const brief = rows.map((r) => ({ id: r.id, title: r.data.title, status: r.status, updatedAt: r.updatedAt, updatedBy: r.updatedBy }));
        return { text: brief.length ? json(brief) : `No ${type} records${a.status ? ` with status ${a.status}` : ""} yet.`, structured: { items: brief } };
      }

      case "vrm_get": {
        const rec = await store.get(type, slugify(a.id));
        return rec ? { text: json(rec), structured: rec } : fail(`No ${type} with id ${a.id}.`);
      }

      case "vrm_check": {
        const rec = normalize(type, a.record);
        const result = { id: rec.id, ...check(type, rec) };
        return { text: json(result), structured: result };
      }

      case "vrm_save": {
        const rec = normalize(type, a.record);
        const result = check(type, rec);
        if (!/^[a-z0-9-]{1,80}$/.test(rec.id)) return fail(`Not saved: ${result.blockers[0] || "invalid id"}`);
        const prev = await store.get(type, rec.id);
        if (prev?.status === "published") {
          if (user.role !== "publisher") return fail(`Not saved: ${type} ${rec.id} is published. Ask a publisher to make the change, or save it under a new id.`);
          if (result.blockers.length) return fail(`Not saved: ${type} ${rec.id} is live, so the change must pass every check:\n- ${result.blockers.join("\n- ")}`);
          if (type === "article") await publisher?.writeArticle({ ...rec, dateModified: new Date().toISOString().slice(0, 10) });
          const saved = await store.put(type, rec.id, { status: "published", data: rec, user: user.label });
          await republishSitemap();
          await audit({ user, tool: name, type, id: rec.id, status: "published", revision: saved.revision });
          return { text: `Updated the live ${type} ${rec.id} (revision ${saved.revision}).`, structured: { id: rec.id, status: "published", revision: saved.revision, ...result } };
        }
        const status = a.submit_for_review ? "in_review" : "draft";
        const saved = await store.put(type, rec.id, { status, data: rec, user: user.label });
        await audit({ user, tool: name, type, id: rec.id, status, revision: saved.revision });
        const next = result.blockers.length
          ? `Fix these before it can be published:\n- ${result.blockers.join("\n- ")}`
          : status === "in_review" ? "Submitted for review; a publisher will check it and publish it." : "Saved as a draft. Call vrm_save with submit_for_review: true when it is ready.";
        return { text: `Saved ${type} ${rec.id} as ${status} (revision ${saved.revision}). It is not live.\n${next}${result.warnings.length ? `\nWarnings:\n- ${result.warnings.join("\n- ")}` : ""}`, structured: { id: rec.id, status, revision: saved.revision, ...result } };
      }

      case "vrm_set_status": {
        if (user.role !== "publisher") return fail("Only a publisher can change the status. Save with submit_for_review: true and a publisher will review it.");
        if (!STATUSES.includes(a.status)) return fail(`status must be one of ${STATUSES.join(", ")}`);
        const id = slugify(a.id);
        const prev = await store.get(type, id);
        if (!prev) return fail(`No ${type} with id ${a.id}.`);
        let url = null;
        if (a.status === "published") {
          const result = check(type, prev.data);
          if (result.blockers.length) return fail(`Not published. Fix first:\n- ${result.blockers.join("\n- ")}`);
          if (type === "article") url = await publisher?.writeArticle(prev.data);
        } else if (prev.status === "published") {
          await publisher?.remove(type, id);
        }
        const saved = await store.put(type, id, { status: a.status, data: prev.data, user: user.label, reviewNote: a.note });
        await republishSitemap();
        await audit({ user, tool: name, type, id, status: a.status, revision: saved.revision });
        const where = url ? ` Live at ${url}` : a.status === "published" && type !== "article" ? " It is served to the site at /api/content/public/" + type + "." : "";
        return { text: `${type} ${id}: ${prev.status} -> ${a.status}.${where}`, structured: { id, status: a.status, url } };
      }

      case "vrm_upload_file": {
        if (!uploads) return fail("Uploads are not configured on this server (UPLOAD_DIR).");
        const r = await saveUpload({ ...uploads, filename: a.filename, base64: a.data_base64 });
        await audit({ user, tool: name, url: r.url, bytes: r.bytes });
        const small = r.width && r.width < 1200 ? `
Warning: ${r.width}x${r.height} px. Article and product images are shown wide; use one at least 1200 px wide (16:9) or it will look soft.` : "";
        return { text: `Stored ${r.kind.toUpperCase()} (${r.size}${r.width ? `, ${r.width}x${r.height} px` : ""}) at ${r.url}${small}`, structured: r };
      }

      default:
        throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: -32602 });
    }
  }

  async function handle(user, msg) {
    const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
    const rpcFail = (code, message) => ({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code, message } });
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return rpcFail(-32600, "Invalid Request");
    if (msg.id === undefined) return null; // notification
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "vrm-content", title: "VRM Structures content", version: "1.0.0", websiteUrl: "https://vrmstructures.in" },
          instructions: "You add articles, products and downloads to vrmstructures.in, a solar mounting structure manufacturer's site, and report how the site performs (vrm_analytics, vrm_seo_audit, vrm_search_console). Call vrm_guide first and follow it. Everything you save waits for review; never tell the user it is published unless vrm_set_status returned published.",
        });
      }
      case "ping": return reply({});
      case "tools/list": return reply({ tools });
      case "tools/call": {
        try {
          const r = await callTool(user, msg.params?.name, msg.params?.arguments || {});
          return reply({ content: [{ type: "text", text: r.text }], ...(r.structured ? { structuredContent: r.structured } : {}), isError: !!r.isError });
        } catch (err) {
          return err.rpc ? rpcFail(err.rpc, err.message) : reply({ content: [{ type: "text", text: `Error: ${err.message}` }], isError: true });
        }
      }
      case "resources/list": return reply({ resources: [] });
      case "prompts/list": return reply({ prompts: [] });
      default: return rpcFail(-32601, `Method not found: ${msg.method}`);
    }
  }

  return { handle };
}
