// File uploads (images for articles and products, PDFs for downloads), stored in the web root so IIS
// serves them as plain static files. Only these formats are accepted, checked by their first bytes,
// not by the name the caller gives. A stored file is never overwritten.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { slugify } from "./model.mjs";

export const KINDS = {
  png: { ext: ".png", max: 5 * 1024 * 1024, test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  jpg: { ext: ".jpg", max: 5 * 1024 * 1024, test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  webp: { ext: ".webp", max: 5 * 1024 * 1024, test: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
  pdf: { ext: ".pdf", max: 15 * 1024 * 1024, test: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
};

export const fmtSize = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

export async function saveUpload({ dir, urlPrefix, filename, base64 }) {
  if (typeof base64 !== "string" || !base64.length) throw new Error("data_base64 is empty");
  const clean = base64.replace(/^data:[^;]+;base64,/, "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) throw new Error("data_base64 is not valid base64");
  const bytes = Buffer.from(clean, "base64");
  const kind = Object.entries(KINDS).find(([, k]) => k.test(bytes));
  if (!kind) throw new Error("only PNG, JPEG, WebP images and PDF files are accepted");
  const [name, k] = kind;
  if (bytes.length > k.max) throw new Error(`${name.toUpperCase()} is ${fmtSize(bytes.length)}; the limit is ${fmtSize(k.max)}. Compress it first.`);

  const base = slugify(path.parse(String(filename || "file")).name) || "file";
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 8);
  const sub = name === "pdf" ? "files" : "images";
  const finalName = `${base}-${hash}${k.ext}`;
  const target = path.join(path.resolve(dir), sub, finalName);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.promises.writeFile(target, bytes, { flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST") throw err; // same bytes, same name: already stored
  }
  return { url: `${urlPrefix.replace(/\/+$/, "")}/${sub}/${finalName}`, kind: name, size: fmtSize(bytes.length), bytes: bytes.length };
}
