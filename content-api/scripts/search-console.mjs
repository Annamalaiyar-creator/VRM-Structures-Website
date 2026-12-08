#!/usr/bin/env node
// Connects Google Search Console to the content API from your own computer: the key file goes
// straight to the API over HTTPS, never through a chat or the server's file system by hand.
// Runs on Node 18+, needs nothing installed.
//
//   node search-console.mjs connect <key.json> [--site sc-domain:vrmstructures.in]
//   node search-console.mjs status
//   node search-console.mjs disconnect
//
// Options (or environment variables):
//   --api <url>    VRM_CONTENT_API   e.g. https://content.vrmstructures.in/api/content
//   --key <key>    VRM_CONTENT_KEY   a publisher API key. Without one, the admin sign-in saved by
//                                    token.mjs is used (node token.mjs sign-in <api-url> <email>).
// Only publishers can connect or disconnect. The API checks the key with Google before saving it,
// keeps it outside the web root and never sends it back.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const die = (msg) => { process.stderr.write(`${msg}\n`); process.exit(1); };
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args.splice(i, 2)[1] : undefined; };
const site = opt("site") || "";
let api = opt("api") || process.env.VRM_CONTENT_API || "";
let bearer = opt("key") || process.env.VRM_CONTENT_KEY || "";
const [command, keyFile] = args;

if (!bearer) {
  const tokenFile = process.env.VRM_TOKEN_FILE || path.join(os.homedir(), ".vrm-content-token.json");
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(tokenFile, "utf8")); } catch { /* none */ }
  if (!saved) die("No credentials: pass --key <publisher key> (or set VRM_CONTENT_KEY), or sign in first with token.mjs.");
  api = api || saved.apiUrl;
  const tokenScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "token.mjs");
  try { bearer = execFileSync(process.execPath, [tokenScript, "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim(); }
  catch { process.exit(1); }
}
if (!api) die("Which API? Pass --api <url> (e.g. https://content.vrmstructures.in/api/content) or set VRM_CONTENT_API.");

async function call(method, body) {
  let res;
  try {
    res = await fetch(`${api.replace(/\/+$/, "")}/settings/search-console`, {
      method,
      headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    die(`Could not reach ${api}: ${err.message}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) die(json.error || `Failed (${res.status})`);
  return json;
}

function report(s) {
  if (!s.connected) return console.log("Search Console is not connected.");
  console.log(`Connected as ${s.account} (${s.source}).`);
  if (s.property) console.log(`Property: ${s.property}. vrm_search_console is ready.`);
  else console.log(`Not yet shared with this account: ${s.propertyError}\nIn Search Console > Settings > Users and permissions, add ${s.account} (Restricted is enough). Nothing else to do here; it works as soon as it is added.`);
}

if (command === "connect") {
  if (!keyFile) die("Usage: node search-console.mjs connect <key.json> [--site sc-domain:vrmstructures.in]");
  let key;
  try { key = JSON.parse(fs.readFileSync(keyFile, "utf8")); } catch (err) { die(`Could not read ${keyFile}: ${err.message}`); }
  report(await call("PUT", { key, site }));
} else if (command === "status") {
  report(await call("GET"));
} else if (command === "disconnect") {
  await call("DELETE");
  console.log("Disconnected; the key was deleted from the server.");
} else {
  die("Usage: node search-console.mjs connect <key.json> [--site ...] | status | disconnect");
}
