// Client ID Metadata Documents (the MCP authorization spec's preferred way for a client to identify
// itself): the client's id is an https URL, and the JSON document at that URL lists its name and
// return addresses. Nunnarivu and newer MCP clients use this instead of registering.
//
// Fetching a URL a stranger gave us is a server-side request risk, so the fetch is fenced in: https on
// the default port only, every resolved address must be public (checked inside the connection's own
// DNS lookup, so a name cannot switch to a private address between the check and the connect), no
// redirects, 5 seconds, 64 KB.
import https from "node:https";
import dns from "node:dns";
import net from "node:net";

const V4_BLOCKED = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
];
const v4num = (ip) => ip.split(".").reduce((n, o) => n * 256 + Number(o), 0);

/** True for an address on the public internet; false for loopback, private, link-local, reserved. */
export function isPublicAddress(ip) {
  if (net.isIPv4(ip)) {
    const n = v4num(ip);
    return !V4_BLOCKED.some(([b, bits]) => Math.floor(n / 2 ** (32 - bits)) === Math.floor(v4num(b) / 2 ** (32 - bits)));
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPublicAddress(mapped[1]);
    if (x === "::" || x === "::1") return false;
    const first = parseInt(x.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link local
    if ((first & 0xff00) === 0xff00) return false; // multicast
    if (x.startsWith("64:ff9b:") || x.startsWith("2001:db8:")) return false;
    return true;
  }
  return false;
}

function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (bad || !addresses.length) return callback(Object.assign(new Error(`${hostname} is not a public address`), { code: "EBLOCKED" }));
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/** Fetches and parses the JSON document at an https client id URL, inside the fences above. */
export function fetchClientDocument(url, { timeoutMs = 5000, maxBytes = 64 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch { return reject(new Error("client id is not a URL")); }
    if (u.protocol !== "https:" || u.port || u.username || u.password || u.hash) {
      return reject(new Error("client id must be a plain https URL"));
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) && !isPublicAddress(host)) return reject(new Error("client id is not a public address"));
    const req = https.get(u, { lookup: guardedLookup, headers: { Accept: "application/json", "User-Agent": "vrm-content-api" }, timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`client id document answered ${res.statusCode}`));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(new Error("client id document is too large")); return; }
        chunks.push(c);
      });
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch { reject(new Error("client id document is not JSON")); }
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("client id document took too long")));
    req.on("error", reject);
  });
}
