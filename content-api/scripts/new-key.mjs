// Makes an API key for one person or agent.
//   node content-api/scripts/new-key.mjs <label> <writer|publisher>
// Prints the key (give it to that person once; it is not stored anywhere) and the entry to append to
// CONTENT_API_KEYS on the server (entries are separated by ";"). To revoke a key, delete its entry.
import { newKey, sha256, ROLES } from "../src/auth.mjs";

const [label, role] = process.argv.slice(2);
if (!label || !/^[a-z0-9._-]{2,40}$/i.test(label) || !ROLES.includes(role)) {
  console.error("Usage: node content-api/scripts/new-key.mjs <label> <writer|publisher>   (label: letters, digits, . _ -)");
  process.exit(1);
}
const key = newKey();
console.log(`Key for ${label} (${role}), shown once:\n  ${key}\n`);
console.log(`Append to CONTENT_API_KEYS on the server:\n  ${label}:${role}:${sha256(key)}`);
