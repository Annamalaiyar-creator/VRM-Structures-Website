#!/usr/bin/env node
// Admin sign-in without OAuth, for MCP clients and scripts that can only send a fixed header.
// Runs on the admin's own computer (Node 18+), needs nothing installed.
//
//   node token.mjs sign-in <api-url> <email>   asks for the password once; saves a refresh token
//   node token.mjs header                      prints {"Authorization":"Bearer ..."}, refreshing first
//                                              when the access token has under 5 minutes left
//   node token.mjs token                       the same, but prints only the access token
//   node token.mjs refresh                     refreshes now, whatever the time left
//   node token.mjs sign-out                    deletes the saved file
//
// <api-url> is e.g. https://content.vrmstructures.in/api/content
// The tokens are saved in ~/.vrm-content-token.json (or VRM_TOKEN_FILE), readable only by you.
// A sign-in lasts 30 days from its last refresh. Changing your admin password ends it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const FILE = process.env.VRM_TOKEN_FILE || path.join(os.homedir(), ".vrm-content-token.json");
const MARGIN = 5 * 60; // seconds

const die = (msg) => { process.stderr.write(`${msg}\n`); process.exit(1); };
const load = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return null; } };
const save = (data) => fs.writeFileSync(FILE, JSON.stringify(data, null, 2), { mode: 0o600 });

async function call(apiUrl, body) {
  let res;
  try {
    res = await fetch(`${apiUrl.replace(/\/+$/, "")}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    die(`Could not reach ${apiUrl}: ${err.message}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) die(json.error_description || json.error || `Sign-in failed (${res.status})`);
  return json;
}

const stored = (apiUrl, t) => ({ apiUrl, access_token: t.access_token, refresh_token: t.refresh_token, expires_at: Math.floor(Date.now() / 1000) + Number(t.expires_in || 0) });

function askPassword(prompt) {
  return new Promise((resolve) => {
    const input = process.stdin;
    if (!input.isTTY) {
      // Piped: read the first line.
      let data = "";
      input.setEncoding("utf8");
      input.on("data", (c) => { data += c; });
      input.on("end", () => resolve(data.split(/\r?\n/)[0]));
      return;
    }
    process.stderr.write(prompt);
    input.setRawMode(true);
    input.setEncoding("utf8");
    input.resume();
    let pw = "";
    const onData = (ch) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n") {
          input.setRawMode(false); input.pause(); input.off("data", onData);
          process.stderr.write("\n");
          return resolve(pw);
        }
        if (c === "\u0003") { process.stderr.write("\n"); process.exit(130); }
        if (c === "\u007f" || c === "\b") pw = pw.slice(0, -1);
        else pw += c;
      }
    };
    input.on("data", onData);
  });
}

async function fresh(force = false) {
  const t = load();
  if (!t?.refresh_token) die(`Not signed in. Run: node ${path.basename(process.argv[1])} sign-in <api-url> <email>`);
  if (!force && t.access_token && t.expires_at - Math.floor(Date.now() / 1000) > MARGIN) return t;
  const next = stored(t.apiUrl, await call(t.apiUrl, { refresh_token: t.refresh_token }));
  save(next);
  return next;
}

const [cmd, a1, a2] = process.argv.slice(2);
if (cmd === "sign-in") {
  if (!a1 || !a2) die("Usage: node token.mjs sign-in <api-url> <email>");
  const password = await askPassword(`Password for ${a2}: `);
  save(stored(a1, await call(a1, { email: a2, password })));
  process.stderr.write(`Signed in. Saved to ${FILE}\n`);
} else if (cmd === "header") {
  process.stdout.write(`${JSON.stringify({ Authorization: `Bearer ${(await fresh()).access_token}` })}\n`);
} else if (cmd === "token") {
  process.stdout.write(`${(await fresh()).access_token}\n`);
} else if (cmd === "refresh") {
  await fresh(true);
  process.stderr.write("Refreshed.\n");
} else if (cmd === "sign-out") {
  fs.rmSync(FILE, { force: true });
  process.stderr.write("Signed out on this computer.\n");
} else {
  die("Commands: sign-in <api-url> <email> | header | token | refresh | sign-out");
}
