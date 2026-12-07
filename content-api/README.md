# VRM content API

Lets the VRM team, and the assistants and tools they authorise, add **articles, products and downloads (brochures, datasheets)** to vrmstructures.in remotely, with a review step before anything goes live. It speaks **MCP** (Model Context Protocol, Streamable HTTP), so any MCP client can connect with an API key, and it serves the published content to the website as JSON.

It runs on VRM's own hosting, next to the website. It needs **Node.js 20 or newer** and no npm packages for the default file store.

## How it works

```
 editor / assistant ──(MCP + API key)──> /api/content/mcp ──> content store (JSON files or SQL Server)
                                                    │
                                    on publish ─────┴──> web root: articles/<id>/index.html,
                                                                    sitemap-content.xml, uploads/
 website (browser) ──> /api/content/public/article ──> published articles, merged into /articles/
```

- **Review first.** A *writer* key saves drafts and submits them for review. Only a *publisher* key publishes, and publishing re-runs every check (length, description, headings, dates, images on the site, links). Prices and certifications are flagged for VRM to confirm.
- **Real pages for search.** The site is a set of static pages on IIS. Publishing an article writes `articles/<id>/index.html` from the site's own page shell, with the title, description, canonical URL, Open Graph tags and Article structured data baked in, and lists it in `sitemap-content.xml`. Unpublishing removes both. A page that came from the git repo is never overwritten: an id that clashes is refused.
- **Deploy-safe.** Generated pages carry a marker and live outside git. After each site deploy the API notices the new page shell and rebuilds its pages, so they always point at the current scripts (checked every 2 minutes and at start-up).
- **Products and downloads** are stored, checked, reviewed and served at `/api/content/public/product` and `/api/content/public/download`. Showing them on the product and download pages is the next site update (those pages are still built from data inside the site code).
- Every write is logged to `audit.jsonl` (who, what, when; never the key).

## Tools (MCP)

| Tool | Key | What it does |
|---|---|---|
| `vrm_guide` | none | Fields of each type, the article block format, the rules and the workflow |
| `vrm_list` | writer | Records of a type with their status |
| `vrm_get` | writer | One record, with revision, last editor and review note |
| `vrm_check` | writer | Runs the publishing checks; saves nothing |
| `vrm_save` | writer | Saves a draft or submits it for review (never publishes) |
| `vrm_upload_file` | writer | Stores a PNG / JPEG / WebP image (5 MB) or PDF (15 MB), checked by content, never overwritten; returns its URL |
| `vrm_set_status` | publisher | Publish, unpublish (draft), or archive |

Statuses: `draft` → `in_review` → `published` → `archived`.

## HTTP routes

Relative to `CONTENT_API_BASE` (default `/api/content`):

- `POST /mcp`: the MCP endpoint. Without a key, every tool except `vrm_guide` answers `401` with `WWW-Authenticate: Bearer`, so MCP clients prompt for the key. 120 requests a minute per key.
- `GET /public/article|product|download`: published records, for the website. No key. CORS allows `SITE_URL`.
- `GET /health`: `{ "ok": true, "store": "FileStore" }`.

## Settings (environment variables)

Set them in Plesk (Node.js > Custom environment variables) or in `content-api/.env` on the server (never committed; `.env*` is in `.gitignore`).

| Variable | Example | Purpose |
|---|---|---|
| `CONTENT_API_KEYS` | `sai:publisher:9f2c…;writer-bot:writer:41ab…` | One entry per key: `label:role:sha256`. Make entries with the script below |
| `CONTENT_DIR` | `C:\Inetpub\vhosts\vrmstructures.in\content-data` | File store and audit log. **Outside `httpdocs`**, writable by the app |
| `SITE_ROOT` | `C:\Inetpub\vhosts\vrmstructures.in\httpdocs` | Web root: where article pages, `sitemap-content.xml` and `uploads/` are written. Writable by the app |
| `SITE_URL` | `https://vrmstructures.in` | Canonical URLs and CORS |
| `CONTENT_API_BASE` | `/api/content` | Path the API answers on |
| `CONTENT_STORE` | `sql` | Optional: store in SQL Server instead of files (uses `SQL_SERVER`, `SQL_DATABASE`, `SQL_USER`, `SQL_PASSWORD`, like `server.js`; run `migrations/001-cms-content.sql` first; needs `npm install` for `mssql`) |
| `UPLOAD_DIR`, `UPLOAD_URL` | | Optional: defaults `SITE_ROOT\uploads` and `/uploads` |
| `REFRESH_SECONDS` | `120` | Optional: how often to check for a new site deploy |

### Keys

```
node content-api/scripts/new-key.mjs sai publisher
node content-api/scripts/new-key.mjs vrm-marketing writer
```

Each prints the key once (hand it to that person; it is stored nowhere) and the `label:role:sha256` entry for `CONTENT_API_KEYS`. To revoke a key, delete its entry and restart the app.

## Setup on the VRM hosting (Plesk, Windows / IIS)

The site is served by IIS from the git repo (repo root = `httpdocs`). Three ways to run the API; **A is recommended** because it keeps the API apart from the static site and needs no change to the site's `web.config`.

**A. Subdomain app in Plesk (recommended)**
1. Plesk > Websites & Domains > Add Subdomain `content.vrmstructures.in` with its document root at `httpdocs/content-api`. Issue an SSL certificate for it.
2. On the subdomain, open **Node.js**, enable it, Node 20+, Application root `httpdocs/content-api`, Application startup file `start.cjs`.
3. Add the environment variables above. Create the `CONTENT_DIR` folder outside `httpdocs` and give the subscription's user modify rights on it and on `httpdocs` (Plesk > Hosting Settings > Additional write/modify permissions).
4. Restart the app and open `https://content.vrmstructures.in/api/content/health`. Then check that `https://content.vrmstructures.in/.env`, `/src/app.mjs` and `/README.md` return 404 (IIS has no MIME type for them by default; if any of them loads, add the `hiddenSegments` and `fileExtensions` rules from `iis/web.config.example`). Prefer Plesk's environment-variable screen over a `.env` file for the keys.
5. Build the site with `VITE_CONTENT_API=https://content.vrmstructures.in/api/content` (one line in `.env.production`; not a secret), so the Articles page reads from the subdomain.
6. Add `Sitemap: https://vrmstructures.in/sitemap-content.xml` to `robots.txt` and submit it in Search Console once the first article is published.

**B. Same domain, under `/api/content`**: run it with iisnode on the main site and route `/api/content/*` to `content-api/start.cjs` (see `iis/web.config.example`; needs the URL Rewrite module). The main `web.config` hides the `content-api` folder from the web; that rule must be relaxed for the handler. No `VITE_CONTENT_API` needed.

**C. Any always-on Node process** (e.g. a Windows service on port 3002) behind an IIS reverse proxy (ARR) for `/api/content`. `node content-api/server.mjs`.

Git deploys keep working: the API only writes files that are not in the repo (`articles/<new-id>/`, `uploads/`, `sitemap-content.xml`, all git-ignored). Plesk's git deployment must not be set to remove files that are not in the repo.

## Connecting a client

Server URL `https://content.vrmstructures.in/api/content/mcp` (option A), transport Streamable HTTP, header `Authorization: Bearer <key>`. For example, from a command line client that supports remote MCP servers:

```
<client> mcp add --transport http vrm-content https://content.vrmstructures.in/api/content/mcp --header "Authorization: Bearer <key>"
```

## Tests

```
node --test content-api/test/*.test.mjs
```

Covers: 401 before dispatch, writer vs publisher, checks blocking publish, page and sitemap written and removed, HTML escaping, clash with an existing page, upload type and size checks, products and downloads, bad requests, the SQL store, and rebuilding pages after a deploy.

## Open questions for the hosting

1. Does the Plesk plan have the **Node.js** extension (with iisnode)? Which Node version?
2. Option A (subdomain), B (same domain) or C (service + reverse proxy)?
3. Is the **URL Rewrite** module installed? (Needed for B; also lets old links redirect in one step.)
4. Can the subscription user get **write access** to `httpdocs` and to a folder outside it for `CONTENT_DIR`?
5. Store content in **files** (default, simplest backups) or in the **SQL Server** database that `server.js` was built for? If SQL: server, database name, and whether we can run the migration.
6. Is the Plesk git deployment set to **keep** files that are not in the repo?
7. Who gets keys: names for publisher keys (approve and publish) and writer keys (draft only).
