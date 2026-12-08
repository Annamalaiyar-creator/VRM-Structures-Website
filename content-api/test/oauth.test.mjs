// node --test content-api/test/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { createContentApi } from "../src/app.mjs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createOAuth, SqlAdmins, sealer } from "../src/oauth.mjs";
import { isPublicAddress, fetchClientDocument } from "../src/cimd.mjs";
import { FileStore } from "../src/stores.mjs";

const API_URL = "https://content.vrmstructures.in/api/content";
const RESOURCE = `${API_URL}/mcp`;
const CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";
const SECRET = "test-secret-that-is-at-least-32-characters-long";

function fakeAdmins() {
  const admin = { id: 7, email: "admin@vrmstructures.in", name: "Site Admin", password: "correct horse battery", stamp: "stamp-1" };
  return {
    admin,
    async verify(email, password) {
      return email === admin.email && password === admin.password ? { id: admin.id, email: admin.email, name: admin.name, stamp: admin.stamp } : null;
    },
    async find(id) {
      return id === admin.id ? { id: admin.id, email: admin.email, name: admin.name, stamp: admin.stamp } : null;
    },
  };
}

const NUNNA_ID = "https://nunnarivu.example/api/connectors/oauth/client-metadata.json";
const NUNNA_CALLBACK = "https://nunnarivu.example/api/connectors/oauth/callback";
// The document Nunnarivu serves at its client id URL (nunna-mcp/src/oauth.rs client_metadata).
const nunnaDoc = { client_id: NUNNA_ID, client_name: "Nunnarivu", client_uri: "https://nunnarivu.example", redirect_uris: [NUNNA_CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none", application_type: "web" };

async function setup({ role = "publisher", docs = { [NUNNA_ID]: nunnaDoc }, allowedHosts = ["*"], directSignIn = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vrm-oauth-"));
  const admins = fakeAdmins();
  const fetched = [];
  const fetchDocument = async (url) => {
    fetched.push(url);
    if (!docs[url]) throw new Error("404");
    return docs[url];
  };
  const oauth = createOAuth({ apiUrl: API_URL, secret: SECRET, admins, role, adminCacheMs: 0, log: { log() {}, error() {} }, fetchDocument, allowedHosts, directSignIn });
  const api = createContentApi({ store: new FileStore(path.join(dir, "content")), oauth, auditFile: path.join(dir, "audit.jsonl") });
  const server = http.createServer(api);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const form = (url, fields, headers = {}) => fetch(`${base}${url}`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  const rpc = async (method, params, token) => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const register = async (body = {}) => {
    const res = await fetch(`${base}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [CALLBACK], ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };
  const authParams = (clientId, challenge, over = {}) => ({
    response_type: "code", client_id: clientId, redirect_uri: CALLBACK, state: "xyz",
    code_challenge: challenge, code_challenge_method: "S256", scope: "content", resource: RESOURCE, ...over,
  });
  /** Full sign-in: register, authorize with the admin's password, exchange the code. */
  const connect = async () => {
    const client = (await register()).body;
    const { verifier, challenge } = pkce();
    const res = await form("/oauth/authorize", { ...authParams(client.client_id, challenge), email: admins.admin.email, password: admins.admin.password, decision: "allow" });
    const code = new URL(res.headers.get("location")).searchParams.get("code");
    const tok = await form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE });
    return { client, tokens: await tok.json() };
  };
  const direct = async (body) => {
    const res = await fetch(`${base}/auth/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  return { dir, base, admins, fetched, form, rpc, register, pkce, authParams, connect, direct, close: () => new Promise((r) => server.close(r)) };
}

test("discovery: 401 on the handshake points to the metadata, which points to the sign-in endpoints", async () => {
  const t = await setup();
  try {
    const anon = await t.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(anon.status, 401);
    const challenge = anon.headers.get("www-authenticate");
    assert.match(challenge, /resource_metadata="https:\/\/content\.vrmstructures\.in\/\.well-known\/oauth-protected-resource\/api\/content\/mcp"/);

    const prm = await (await fetch(`${t.base}/.well-known/oauth-protected-resource/api/content/mcp`)).json();
    assert.equal(prm.resource, RESOURCE);
    assert.deepEqual(prm.authorization_servers, ["https://content.vrmstructures.in"]);
    const rootPrm = await (await fetch(`${t.base}/.well-known/oauth-protected-resource`)).json();
    assert.equal(rootPrm.resource, RESOURCE);

    const asm = await (await fetch(`${t.base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asm.issuer, "https://content.vrmstructures.in");
    assert.equal(asm.authorization_endpoint, `${API_URL}/oauth/authorize`);
    assert.equal(asm.token_endpoint, `${API_URL}/oauth/token`);
    assert.equal(asm.registration_endpoint, `${API_URL}/oauth/register`);
    assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);
    assert.equal(asm.client_id_metadata_document_supported, true);

    const pre = await fetch(`${t.base}/oauth/token`, { method: "OPTIONS" });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), "*");
  } finally { await t.close(); }
});

test("registration accepts https, loopback and app redirects and refuses the rest", async () => {
  const t = await setup();
  try {
    for (const ok of [CALLBACK, "http://127.0.0.1:33418/callback", "http://localhost:6274/oauth/callback", "cursor://anysphere.cursor-retrieval/oauth/callback"]) {
      assert.equal((await t.register({ redirect_uris: [ok] })).status, 201, ok);
    }
    for (const bad of ["javascript:alert(1)", "http://evil.example/cb", "https://chatgpt.com/cb#frag", "data:text/html,x", "not a url"]) {
      assert.equal((await t.register({ redirect_uris: [bad] })).status, 400, bad);
    }
    assert.equal((await t.register({ redirect_uris: [] })).status, 400);
    const conf = await t.register({ token_endpoint_auth_method: "client_secret_post" });
    assert.ok(conf.body.client_secret);
    assert.match(conf.body.client_id, /^vrmc_/);
  } finally { await t.close(); }
});

test("an admin signs in, the assistant gets tokens and can publish as that admin", async () => {
  const t = await setup();
  try {
    const client = (await t.register()).body;
    const { verifier, challenge } = t.pkce();
    const params = t.authParams(client.client_id, challenge);

    const page = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    const html = await page.text();
    assert.match(html, /Connect an assistant to vrmstructures\.in/);
    assert.match(html, /<b>ChatGPT<\/b> wants to make changes/);
    assert.match(html, /autocomplete="current-password"/);
    assert.match(html, /go back to <b>chatgpt\.com<\/b>/);
    assert.match(html, /Publish them on the website/);

    const wrong = await t.form("/oauth/authorize", { ...params, email: "admin@vrmstructures.in", password: "nope", decision: "allow" });
    assert.equal(wrong.status, 401);
    assert.match(await wrong.text(), /don&#39;t match an admin account/);

    const ok = await t.form("/oauth/authorize", { ...params, email: "Admin@VRMStructures.in ", password: t.admins.admin.password, decision: "allow" });
    assert.equal(ok.status, 302);
    const loc = new URL(ok.headers.get("location"));
    assert.equal(`${loc.origin}${loc.pathname}`, CALLBACK);
    assert.equal(loc.searchParams.get("state"), "xyz");
    assert.equal(loc.searchParams.get("iss"), "https://content.vrmstructures.in");
    const code = loc.searchParams.get("code");

    const badVerifier = await t.form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: "x".repeat(43) });
    assert.equal(badVerifier.status, 400);
    const otherClient = (await t.register()).body;
    const stolen = await t.form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: otherClient.client_id, code_verifier: verifier });
    assert.equal(stolen.status, 400);

    const tok = await t.form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier, resource: RESOURCE });
    assert.equal(tok.status, 200);
    const tokens = await tok.json();
    assert.match(tokens.access_token, /^vrmo_/);
    assert.match(tokens.refresh_token, /^vrmr_/);
    assert.equal(tokens.token_type, "Bearer");
    assert.ok(!tokens.access_token.includes("admin@"), "tokens are sealed, not readable");

    const replay = await t.form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: verifier });
    assert.equal(replay.status, 400);

    const init = await t.rpc("initialize", { protocolVersion: "2025-06-18" }, tokens.access_token);
    assert.equal(init.status, 200);
    const saved = await t.rpc("tools/call", { name: "vrm_save", arguments: { type: "download", record: { title: "Corporate brochure 2026", description: "x" } } }, tokens.access_token);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.result.isError, false);
    const status = await t.rpc("tools/call", { name: "vrm_set_status", arguments: { type: "download", id: "corporate-brochure-2026", status: "archived" } }, tokens.access_token);
    assert.equal(status.body.result.isError, false, "an admin is a publisher");
    const audit = fs.readFileSync(path.join(t.dir, "audit.jsonl"), "utf8");
    assert.match(audit, /"user":"admin@vrmstructures\.in"/);
  } finally { await t.close(); }
});

test("refresh works until the admin's password changes; then every token stops", async () => {
  const t = await setup();
  try {
    const { client, tokens } = await t.connect();
    const refreshed = await t.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal(refreshed.status, 200);
    const next = await refreshed.json();
    assert.equal((await t.rpc("ping", {}, next.access_token)).status, 200);

    t.admins.admin.stamp = "stamp-2"; // the admin changed their password
    const denied = await t.rpc("ping", {}, next.access_token);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate"), /error="invalid_token"/);
    const again = await t.form("/oauth/token", { grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: client.client_id });
    assert.equal(again.status, 400);
    assert.match((await again.json()).error_description, /password changed/);
  } finally { await t.close(); }
});

test("bad links show a page instead of redirecting; protocol errors go back to the client", async () => {
  const t = await setup();
  try {
    const client = (await t.register()).body;
    const { challenge } = t.pkce();
    const unknown = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(t.authParams("vrmc_forged", challenge))}`, { redirect: "manual" });
    assert.equal(unknown.status, 400);
    assert.match(await unknown.text(), /isn't valid/);
    const otherRedirect = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(t.authParams(client.client_id, challenge, { redirect_uri: "https://evil.example/cb" }))}`, { redirect: "manual" });
    assert.equal(otherRedirect.status, 400);

    const noPkce = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(t.authParams(client.client_id, "", { code_challenge_method: "plain" }))}`, { redirect: "manual" });
    assert.equal(noPkce.status, 302);
    assert.equal(new URL(noPkce.headers.get("location")).searchParams.get("error"), "invalid_request");
    const otherResource = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(t.authParams(client.client_id, challenge, { resource: "https://other.example/mcp" }))}`, { redirect: "manual" });
    assert.equal(new URL(otherResource.headers.get("location")).searchParams.get("error"), "invalid_target");

    const cancel = await t.form("/oauth/authorize", { ...t.authParams(client.client_id, challenge), decision: "deny" });
    assert.equal(cancel.status, 302);
    assert.equal(new URL(cancel.headers.get("location")).searchParams.get("error"), "access_denied");
  } finally { await t.close(); }
});

test("sign-in attempts are limited per email", async () => {
  const t = await setup();
  try {
    const client = (await t.register()).body;
    const { challenge } = t.pkce();
    const params = t.authParams(client.client_id, challenge);
    for (let i = 0; i < 8; i += 1) {
      await t.form("/oauth/authorize", { ...params, email: t.admins.admin.email, password: `wrong-${i}`, decision: "allow" });
    }
    const locked = await t.form("/oauth/authorize", { ...params, email: t.admins.admin.email, password: t.admins.admin.password, decision: "allow" });
    assert.notEqual(locked.status, 302);
    assert.match(await locked.text(), /Too many sign-in attempts/);
  } finally { await t.close(); }
});

test("confidential clients must send their secret; forged and writer tokens are limited", async () => {
  const t = await setup({ role: "writer" });
  try {
    const conf = (await t.register({ token_endpoint_auth_method: "client_secret_post" })).body;
    const noSecret = await t.form("/oauth/token", { grant_type: "refresh_token", refresh_token: "vrmr_x", client_id: conf.client_id });
    assert.equal(noSecret.status, 401);
    const basic = Buffer.from(`${encodeURIComponent(conf.client_id)}:${conf.client_secret}`).toString("base64");
    const withSecret = await t.form("/oauth/token", { grant_type: "refresh_token", refresh_token: "vrmr_x" }, { Authorization: `Basic ${basic}` });
    assert.equal(withSecret.status, 400, "client accepted; the refresh token is what is wrong");

    const other = sealer("another-secret-that-is-also-32-characters-long");
    assert.equal((await t.rpc("ping", {}, `vrmo_${other.seal({ t: "at", sub: 7, st: "stamp-1", aud: RESOURCE, exp: 9e9 })}`)).status, 401);

    const { tokens } = await t.connect();
    const publish = await t.rpc("tools/call", { name: "vrm_set_status", arguments: { type: "article", id: "x", status: "published" } }, tokens.access_token);
    assert.equal(publish.body.result.isError, true);
    assert.match(publish.body.result.content[0].text, /Only a publisher/);
  } finally { await t.close(); }
});

test("SqlAdmins checks the bcrypt hashes in dbo.AdminUsers and fingerprints the password", async () => {
  const hash = await bcrypt.hash("a-long-admin-password", 4);
  const rows = [{ AdminId: 1, Email: "sales@vrmstructures.in", DisplayName: "Sales", PasswordHash: hash }];
  const fakeSql = { NVarChar: () => "nvarchar", Int: "int" };
  const pool = {
    request() {
      const inputs = {};
      return {
        input(name, _type, value) { inputs[name] = value; return this; },
        async query() {
          return { recordset: rows.filter((r) => (inputs.email ? r.Email === inputs.email : r.AdminId === inputs.id)) };
        },
      };
    },
  };
  const admins = new SqlAdmins(pool, fakeSql, bcrypt);
  const ok = await admins.verify("sales@vrmstructures.in", "a-long-admin-password");
  assert.equal(ok.id, 1);
  assert.equal(ok.stamp, SqlAdmins.stamp(hash));
  assert.ok(!ok.stamp.includes(hash.slice(7, 20)), "the stamp does not reveal the hash");
  assert.equal(await admins.verify("sales@vrmstructures.in", "wrong"), null);
  assert.equal(await admins.verify("nobody@vrmstructures.in", "a-long-admin-password"), null);
  assert.equal((await admins.find(1)).email, "sales@vrmstructures.in");
  assert.equal(await admins.find(2), null);
});

test("Nunnarivu connects with its client id document (no registration)", async () => {
  const t = await setup();
  try {
    const { verifier, challenge } = t.pkce();
    const params = t.authParams(NUNNA_ID, challenge, { redirect_uri: NUNNA_CALLBACK });
    const page = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(params)}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<b>Nunnarivu<\/b> wants to make changes/);
    assert.match(html, /go back to <b>nunnarivu\.example<\/b>/);

    const wrongReturn = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams({ ...params, redirect_uri: "https://evil.example/cb" })}`, { redirect: "manual" });
    assert.equal(wrongReturn.status, 400);

    const ok = await t.form("/oauth/authorize", { ...params, email: t.admins.admin.email, password: t.admins.admin.password, decision: "allow" });
    const loc = new URL(ok.headers.get("location"));
    assert.equal(`${loc.origin}${loc.pathname}`, NUNNA_CALLBACK);
    const tok = await t.form("/oauth/token", { grant_type: "authorization_code", code: loc.searchParams.get("code"), redirect_uri: NUNNA_CALLBACK, client_id: NUNNA_ID, code_verifier: verifier, resource: RESOURCE });
    assert.equal(tok.status, 200);
    const tokens = await tok.json();
    assert.equal((await t.rpc("tools/list", {}, tokens.access_token)).status, 200);
    const refreshed = await t.form("/oauth/token", { grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: NUNNA_ID });
    assert.equal(refreshed.status, 200);
    assert.equal(t.fetched.filter((u) => u === NUNNA_ID).length, 1, "the document is fetched once and cached");
  } finally { await t.close(); }
});

test("a client id document that does not name itself, or cannot be fetched, is refused", async () => {
  const liar = "https://liar.example/client.json";
  const t = await setup({ docs: { [liar]: { ...nunnaDoc, client_id: "https://someone-else.example/client.json" } } });
  try {
    const { challenge } = t.pkce();
    for (const id of [liar, "https://missing.example/client.json", "http://plain.example/client.json"]) {
      const r = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(t.authParams(id, challenge, { redirect_uri: NUNNA_CALLBACK }))}`, { redirect: "manual" });
      assert.equal(r.status, 400, id);
    }
  } finally { await t.close(); }
});

test("client id documents are only fetched from public https addresses", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "142.250.1.1", "2606:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
  await assert.rejects(fetchClientDocument("http://example.com/c.json"), /plain https/);
  await assert.rejects(fetchClientDocument("https://example.com:8443/c.json"), /plain https/);
  await assert.rejects(fetchClientDocument("https://127.0.0.1/c.json"), /public/);
  await assert.rejects(fetchClientDocument("https://localhost/c.json"), /public address/);
});

test("without OAuth: sign in with email and password, refresh whenever needed", async () => {
  const t = await setup();
  try {
    const wrong = await t.direct({ email: t.admins.admin.email, password: "nope" });
    assert.equal(wrong.status, 401);
    const first = await t.direct({ email: t.admins.admin.email, password: t.admins.admin.password });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("access-control-allow-origin"), null, "web pages cannot call it");
    assert.match(first.body.access_token, /^vrmo_/);
    assert.equal((await t.rpc("ping", {}, first.body.access_token)).status, 200);

    const again = await t.direct({ refresh_token: first.body.refresh_token });
    assert.equal(again.status, 200, "refresh works at any time, not only after expiry");
    assert.notEqual(again.body.access_token, first.body.access_token);
    assert.equal((await t.rpc("ping", {}, again.body.access_token)).status, 200);

    const { client, tokens } = await t.connect();
    assert.equal((await t.direct({ refresh_token: tokens.refresh_token })).status, 400, "OAuth refresh tokens stay with their client");
    assert.equal((await t.form("/oauth/token", { grant_type: "refresh_token", refresh_token: again.body.refresh_token, client_id: client.client_id })).status, 400);

    t.admins.admin.stamp = "changed";
    assert.equal((await t.direct({ refresh_token: again.body.refresh_token })).status, 400);
  } finally { await t.close(); }
});

test("scripts/token.mjs signs in once and hands out a fresh header", async () => {
  const t = await setup();
  try {
    const script = fileURLToPath(new URL("../scripts/token.mjs", import.meta.url));
    const env = { ...process.env, VRM_TOKEN_FILE: path.join(t.dir, "token.json") };
    const run = (args, input) => new Promise((resolve) => {
      const child = execFile(process.execPath, [script, ...args], { env }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
      child.stdin.end(input ?? "");
    });
    const signIn = await run(["sign-in", t.base, t.admins.admin.email], `${t.admins.admin.password}\n`);
    assert.equal(signIn.code, 0, signIn.stderr);
    const header = JSON.parse((await run(["header"])).stdout);
    assert.match(header.Authorization, /^Bearer vrmo_/);
    assert.equal((await t.rpc("ping", {}, header.Authorization.slice(7))).status, 200);
    assert.equal((await run(["refresh"])).code, 0);
    const after = JSON.parse((await run(["header"])).stdout);
    assert.notEqual(after.Authorization, header.Authorization);
    const bad = await run(["sign-in", t.base, t.admins.admin.email], "wrong\n");
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /don't match/);
  } finally { await t.close(); }
});

test("by default only Nunnarivu can connect; other apps and sign-in without OAuth are refused", async () => {
  const realId = "https://nunna.cyberfreezedev.com/api/connectors/oauth/client-metadata.json";
  const realCallback = "https://nunna.cyberfreezedev.com/api/connectors/oauth/callback";
  const t = await setup({
    allowedHosts: ["nunna.cyberfreezedev.com"],
    directSignIn: false,
    docs: { [realId]: { ...nunnaDoc, client_id: realId, redirect_uris: [realCallback] }, [NUNNA_ID]: nunnaDoc },
  });
  try {
    const { verifier, challenge } = t.pkce();
    const params = t.authParams(realId, challenge, { redirect_uri: realCallback });
    assert.equal((await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(params)}`)).status, 200);
    const ok = await t.form("/oauth/authorize", { ...params, email: t.admins.admin.email, password: t.admins.admin.password, decision: "allow" });
    const code = new URL(ok.headers.get("location")).searchParams.get("code");
    const tok = await t.form("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: realCallback, client_id: realId, code_verifier: verifier });
    assert.equal(tok.status, 200);

    const other = await fetch(`${t.base}/oauth/authorize?${new URLSearchParams(t.authParams(NUNNA_ID, challenge, { redirect_uri: NUNNA_CALLBACK }))}`);
    assert.equal(other.status, 400);
    assert.match(await other.text(), /isn&#39;t one of the apps allowed/);
    assert.ok(!t.fetched.includes(NUNNA_ID), "documents of apps not allowed are never fetched");
    assert.equal((await t.register()).status, 400, "chatgpt.com cannot register");
    assert.equal((await t.register({ redirect_uris: ["http://127.0.0.1:33418/callback"] })).status, 400, "desktop apps cannot register");
    assert.equal((await t.register({ client_name: "Nunnarivu", redirect_uris: [realCallback] })).status, 201, "Nunnarivu's fallback registration works");
    assert.equal((await t.direct({ email: t.admins.admin.email, password: t.admins.admin.password })).status, 404);
  } finally { await t.close(); }
});
