// node --test content-api/test
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createContentApi } from "../src/app.mjs";
import { parseKeys, sha256 } from "../src/auth.mjs";
import { FileStore, SqlStore } from "../src/stores.mjs";
import { SitePublisher, GENERATED_MARK } from "../src/render.mjs";

const SHELL = `<!doctype html><html lang="en-IN"><head><meta charset="UTF-8" /><title>VRM Structures</title></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>`;
const WRITER = "vrm_writer_test_key";
const PUBLISHER = "vrm_publisher_test_key";

function words(n) {
  return Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
}

function article(over = {}) {
  return {
    title: "How to choose purlin spacing for RCC roof solar structures",
    category: "Engineering",
    excerpt: "Purlin spacing decides how a module carries wind load. This guide explains the checks an EPC engineer runs before fixing the spacing.",
    datePublished: "2026-12-01",
    content: ["HEADING:Why spacing matters", words(320), "LINK:See RCC roof structures|/products/rcc-roof-mms/"],
    ...over,
  };
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-content-"));
  const site = path.join(dir, "site");
  fs.mkdirSync(path.join(site, "articles", "existing-page"), { recursive: true });
  fs.writeFileSync(path.join(site, "404.html"), SHELL);
  fs.writeFileSync(path.join(site, "articles", "existing-page", "index.html"), "<html>prerendered page from the repo</html>");
  const keys = parseKeys(`writer-agent:writer:${sha256(WRITER)}; editor:publisher:${sha256(PUBLISHER)}`);
  const api = createContentApi({
    store: new FileStore(path.join(dir, "content")),
    publisher: new SitePublisher(site, "https://vrmstructures.in"),
    keys,
    uploads: { dir: path.join(site, "uploads"), urlPrefix: "/uploads" },
    auditFile: path.join(dir, "content", "audit.jsonl"),
  });
  const server = http.createServer(api);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let id = 0;
  const rpc = async (method, params, key) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    return { status: res.status, headers: res.headers, body: res.status === 202 ? null : await res.json() };
  };
  const call = async (name, args, key) => {
    const r = await rpc("tools/call", { name, arguments: args }, key);
    return { ...r, result: r.body?.result };
  };
  return { dir, site, base, rpc, call, close: () => new Promise((r) => server.close(r)) };
}

test("every request needs a key, the handshake included; with a key the tools work", async () => {
  const t = await setup();
  try {
    const anonInit = await t.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(anonInit.status, 401);
    assert.match(anonInit.headers.get("www-authenticate"), /Bearer/);
    const init = await t.rpc("initialize", { protocolVersion: "2025-06-18" }, WRITER);
    assert.equal(init.status, 200);
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    const list = await t.rpc("tools/list", {}, WRITER);
    assert.ok(list.body.result.tools.some((x) => x.name === "vrm_save"));
    assert.ok(list.body.result.tools.every((x) => !("public" in x)));
    const guide = await t.call("vrm_guide", {}, WRITER);
    assert.match(guide.result.content[0].text, /HEADING:/);

    const anon = await t.call("vrm_list", { type: "article" });
    assert.equal(anon.status, 401);
    assert.match(anon.headers.get("www-authenticate"), /Bearer/);
    const wrong = await t.call("vrm_guide", {}, "not-a-key");
    assert.equal(wrong.status, 401);
  } finally { await t.close(); }
});

test("a writer's article stays a draft and is not public", async () => {
  const t = await setup();
  try {
    const saved = await t.call("vrm_save", { type: "article", record: article(), submit_for_review: true }, WRITER);
    assert.equal(saved.result.isError, false);
    assert.equal(saved.result.structuredContent.status, "in_review");
    assert.equal(saved.result.structuredContent.id, "how-to-choose-purlin-spacing-for-rcc-roof-solar-structures");
    assert.deepEqual(await (await fetch(`${t.base}/public/article`)).json(), []);

    const denied = await t.call("vrm_set_status", { type: "article", id: saved.result.structuredContent.id, status: "published" }, WRITER);
    assert.equal(denied.result.isError, true);
    assert.match(denied.result.content[0].text, /publisher/);
    assert.ok(!fs.existsSync(path.join(t.site, "articles", saved.result.structuredContent.id)));
  } finally { await t.close(); }
});

test("publishing runs the checks, writes the page and the content sitemap; unpublishing removes them", async () => {
  const t = await setup();
  try {
    await t.call("vrm_save", { type: "article", record: article({ id: "thin-article", content: ["HEADING:x", "too short"] }) }, WRITER);
    const blocked = await t.call("vrm_set_status", { type: "article", id: "thin-article", status: "published" }, PUBLISHER);
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /at least 300/);

    const rec = article({ id: "purlin-spacing", title: "Purlin spacing <script>alert(1)</script> for RCC roofs" });
    await t.call("vrm_save", { type: "article", record: rec }, WRITER);
    const pub = await t.call("vrm_set_status", { type: "article", id: "purlin-spacing", status: "published" }, PUBLISHER);
    assert.equal(pub.result.isError, false, pub.result.content[0].text);
    assert.equal(pub.result.structuredContent.url, "https://vrmstructures.in/articles/purlin-spacing/");

    const html = fs.readFileSync(path.join(t.site, "articles", "purlin-spacing", "index.html"), "utf8");
    assert.ok(html.includes(GENERATED_MARK));
    assert.ok(html.includes('<link rel="canonical" href="https://vrmstructures.in/articles/purlin-spacing/" data-prerendered="" />'));
    assert.ok(!html.includes("<script>alert(1)</script>"), "title must be escaped");
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes('"@type":"BlogPosting"'), "same schema type as the app's article view");
    assert.ok(html.includes('"author":{"@type":"Organization","name":"VRM Structures Engineering Team"'));
    assert.equal((html.match(/<title/g) || []).length, 1);
    assert.ok(html.includes("<title data-prerendered=\"\">Purlin spacing &lt;script&gt;"), "app removes it on load, like prerendered pages");
    assert.ok(html.includes('<script type="module" src="/assets/index.js"></script>'), "the app still loads");

    const sitemap = fs.readFileSync(path.join(t.site, "sitemap-content.xml"), "utf8");
    assert.ok(sitemap.includes("<loc>https://vrmstructures.in/articles/purlin-spacing/</loc>"));

    const res = await fetch(`${t.base}/public/article`);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://vrmstructures.in");
    const live = await res.json();
    assert.equal(live.length, 1);
    assert.equal(live[0].id, "purlin-spacing");
    assert.equal(live[0].date, "December 1, 2026");
    assert.equal(live[0].plainParagraphs, true);

    const edit = await t.call("vrm_save", { type: "article", record: { ...rec, excerpt: rec.excerpt + " Updated." } }, WRITER);
    assert.equal(edit.result.isError, true, "a writer cannot change a live article");

    const down = await t.call("vrm_set_status", { type: "article", id: "purlin-spacing", status: "archived", note: "superseded" }, PUBLISHER);
    assert.equal(down.result.isError, false);
    assert.ok(!fs.existsSync(path.join(t.site, "articles", "purlin-spacing", "index.html")));
    assert.ok(!fs.readFileSync(path.join(t.site, "sitemap-content.xml"), "utf8").includes("purlin-spacing"));
    assert.deepEqual(await (await fetch(`${t.base}/public/article`)).json(), []);

    const auditLines = fs.readFileSync(path.join(t.dir, "content", "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(auditLines.some((l) => l.user === "editor" && l.status === "published"));
    assert.ok(auditLines.every((l) => !JSON.stringify(l).includes(PUBLISHER)), "keys never reach the log");
  } finally { await t.close(); }
});

test("an id that is already a page on the site is never overwritten", async () => {
  const t = await setup();
  try {
    await t.call("vrm_save", { type: "article", record: article({ id: "existing-page" }) }, WRITER);
    const r = await t.call("vrm_set_status", { type: "article", id: "existing-page", status: "published" }, PUBLISHER);
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /already a page/);
    assert.equal(fs.readFileSync(path.join(t.site, "articles", "existing-page", "index.html"), "utf8"), "<html>prerendered page from the repo</html>");
  } finally { await t.close(); }
});

test("uploads accept real images and PDFs only", async () => {
  const t = await setup();
  try {
    const ihdr = Buffer.alloc(64); ihdr.write("IHDR", 4, "latin1"); ihdr.writeUInt32BE(600, 8); ihdr.writeUInt32BE(600, 12);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr]);
    const ok = await t.call("vrm_upload_file", { filename: "RCC Elevated.PNG", data_base64: png.toString("base64") }, WRITER);
    assert.equal(ok.result.isError, false);
    assert.match(ok.result.structuredContent.url, /^\/uploads\/images\/rcc-elevated-[0-9a-f]{8}\.png$/);
    assert.match(ok.result.content[0].text, /1200 px wide/, "a tiny image gets a size warning");
    assert.ok(fs.existsSync(path.join(t.site, ok.result.structuredContent.url)));

    const pdf = await t.call("vrm_upload_file", { filename: "datasheet.pdf", data_base64: Buffer.from("%PDF-1.7\n...").toString("base64") }, WRITER);
    assert.match(pdf.result.structuredContent.url, /^\/uploads\/files\/datasheet-[0-9a-f]{8}\.pdf$/);

    const fake = await t.call("vrm_upload_file", { filename: "shell.png", data_base64: Buffer.from("<% Response.Write(1) %>").toString("base64") }, WRITER);
    assert.equal(fake.result.isError, true);
    assert.match(fake.result.content[0].text, /only PNG, JPEG, WebP images and PDF/);

    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5 * 1024 * 1024 + 10)]);
    const tooBig = await t.call("vrm_upload_file", { filename: "big.jpg", data_base64: big.toString("base64") }, WRITER);
    assert.equal(tooBig.result.isError, true);
    assert.match(tooBig.result.content[0].text, /limit is 5\.0 MB/);

    const anon = await t.call("vrm_upload_file", { filename: "a.png", data_base64: png.toString("base64") });
    assert.equal(anon.status, 401);
  } finally { await t.close(); }
});

test("products and downloads save, check and publish to the public feed", async () => {
  const t = await setup();
  try {
    const product = {
      title: "Ballast structure for RCC roofs",
      summary: "A non-penetrative ballast mounting structure for flat RCC roofs, in HDG angle or aluminium, for sites where the roof membrane must stay intact.",
      description: [words(130)],
      specs: [{ name: "Material", value: "HDG angle" }, { name: "Coating", value: "80-90 microns" }, { name: "Wind speed", value: "180 km/h" }],
    };
    const chk = await t.call("vrm_check", { type: "product", record: product }, WRITER);
    assert.deepEqual(chk.result.structuredContent.blockers, []);
    assert.ok(chk.result.structuredContent.warnings.some((w) => /MOQ/.test(w)));
    await t.call("vrm_save", { type: "product", record: product }, WRITER);
    const pub = await t.call("vrm_set_status", { type: "product", id: "ballast-structure-for-rcc-roofs", status: "published" }, PUBLISHER);
    assert.equal(pub.result.isError, false);
    const feed = await (await fetch(`${t.base}/public/product`)).json();
    assert.equal(feed[0].title, "Ballast structure for RCC roofs");

    const priced = await t.call("vrm_check", { type: "download", record: { title: "Price list for mini rails 2026", category: "Brochures", description: "Rs 120 per kg for 100 mm mini rails, ISO 9001 certified plant." } }, WRITER);
    const w = priced.result.structuredContent.warnings.join(" ");
    assert.match(w, /price/);
    assert.match(w, /certification/);
    assert.ok(priced.result.structuredContent.blockers.some((b) => /pdfUrl/.test(b)));
  } finally { await t.close(); }
});

test("bad requests get clear errors", async () => {
  const t = await setup();
  try {
    const notJson = await fetch(`${t.base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${WRITER}` }, body: "{oops" });
    assert.equal(notJson.status, 400);
    const unknownType = await t.call("vrm_list", { type: "page" }, WRITER);
    assert.equal(unknownType.result.isError, true);
    const unknownTool = await t.rpc("tools/call", { name: "nope", arguments: {} }, WRITER);
    assert.equal(unknownTool.body.error.code, -32602);
    const note = await fetch(`${t.base}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${WRITER}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    assert.equal(note.status, 202);
    assert.equal((await fetch(`${t.base}/public/secrets`)).status, 404);
    assert.throws(() => parseKeys("someone:admin:abc"), /label:role:sha256hex/);
  } finally { await t.close(); }
});

test("SqlStore keeps the same envelope in dbo.CmsContent", async () => {
  const rows = new Map();
  const sql = { NVarChar: () => "nvarchar", MAX: -1 };
  const pool = {
    request() {
      const inputs = {};
      const r = {
        input(name, _type, value) { inputs[name] = value; return r; },
        async query(q) {
          const key = `${inputs.type}/${inputs.id}`;
          if (q.startsWith("MERGE")) { rows.set(key, { DataJson: inputs.json, Status: inputs.status, type: inputs.type }); return { recordset: [] }; }
          if (q.includes("AND ContentId")) return { recordset: rows.has(key) ? [rows.get(key)] : [] };
          return { recordset: [...rows.values()].filter((x) => x.type === inputs.type && (!inputs.status || x.Status === inputs.status)) };
        },
      };
      return r;
    },
  };
  const store = new SqlStore(pool, sql);
  const a = await store.put("article", "x-one", { status: "draft", data: { title: "One" }, user: "w" });
  const b = await store.put("article", "x-one", { status: "published", data: { title: "One v2" }, user: "p" });
  assert.equal(a.revision, 1);
  assert.equal(b.revision, 2);
  assert.equal(b.createdBy, "w");
  assert.equal(b.updatedBy, "p");
  assert.ok(b.publishedAt);
  assert.equal((await store.list("article", { status: "published" })).length, 1);
  assert.equal((await store.get("article", "x-one")).data.title, "One v2");
});

test("after a deploy changes the site shell, generated pages are rebuilt with the new script names", async () => {
  const t = await setup();
  try {
    await t.call("vrm_save", { type: "article", record: article({ id: "shell-refresh" }) }, WRITER);
    await t.call("vrm_set_status", { type: "article", id: "shell-refresh", status: "published" }, PUBLISHER);
    const page = path.join(t.site, "articles", "shell-refresh", "index.html");
    assert.ok(fs.readFileSync(page, "utf8").includes("/assets/index.js"));

    const store = new FileStore(path.join(t.dir, "content"));
    const pub = new SitePublisher(t.site, "https://vrmstructures.in");
    const published = await store.list("article", { status: "published" });
    assert.equal(await pub.refresh(published), 1, "first run renders everything");
    assert.equal(await pub.refresh(published), 0, "nothing changed");

    fs.writeFileSync(path.join(t.site, "404.html"), SHELL.replace("/assets/index.js", "/assets/index-NEW123.js"));
    assert.equal(await pub.refresh(published), 1);
    const html = fs.readFileSync(page, "utf8");
    assert.ok(html.includes("/assets/index-NEW123.js"));
    assert.ok(!html.includes('src="/assets/index.js"'));
  } finally { await t.close(); }
});

test("a malformed address gets a 400 and the server keeps running", async () => {
  const t = await setup();
  try {
    const { port } = new URL(t.base);
    for (const raw of ["//", "//x:y@", "//[::1"]) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: raw, method: "GET" }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on("error", reject);
        req.end();
      });
      assert.ok([400, 404].includes(status), `${raw}: ${status}`);
    }
    assert.equal((await fetch(`${t.base}/health`)).status, 200);
  } finally { await t.close(); }
});
