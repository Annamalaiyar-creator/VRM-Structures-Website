// API keys. Each person or agent gets their own key; the server stores only its SHA-256 hash.
//
// CONTENT_API_KEYS holds one entry per key, separated by ";":   <label>:<role>:<sha256 hex of the key>
//   role "writer":    read, check, save drafts, submit for review, upload files
//   role "publisher": everything a writer can, plus publish, unpublish and archive
// Make a key with:  node content-api/scripts/new-key.mjs <label> <role>
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const ROLES = ["writer", "publisher"];
export const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

export function parseKeys(spec = "") {
  return String(spec)
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const [label, role, hash] = entry.split(":").map((s) => s.trim());
      if (!label || !ROLES.includes(role) || !/^[0-9a-f]{64}$/.test(hash || "")) {
        throw new Error(`CONTENT_API_KEYS entry is not "label:role:sha256hex": ${entry.slice(0, 40)}`);
      }
      return { label, role, hash };
    });
}

/** Returns { label, role } for a valid bearer token, null for none, false for a wrong one. */
export function authenticate(header, keys) {
  const m = /^Bearer\s+(\S+)$/i.exec(header || "");
  if (!m) return header ? false : null;
  const given = Buffer.from(sha256(m[1]), "hex");
  for (const k of keys) {
    if (timingSafeEqual(given, Buffer.from(k.hash, "hex"))) return { label: k.label, role: k.role };
  }
  return false;
}

export function newKey() {
  return `vrm_${randomBytes(24).toString("base64url")}`;
}
