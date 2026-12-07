# VRM content API

Lets the VRM team, and the assistants and tools they authorise, add **articles, products and downloads (brochures, datasheets)** to vrmstructures.in remotely, with a review step before anything goes live. It speaks **MCP** (Model Context Protocol, Streamable HTTP), and it serves the published content to the website as JSON.

- **Website admins** connect **Nunnarivu** by pasting one URL and signing in with the admin email and password they already use for the website. Nothing to install, no key to copy. For now Nunnarivu is the only app allowed to connect; others (claude.ai, ChatGPT, Claude Desktop, Cursor, VS Code) can be allowed with one setting (`OAUTH_ALLOWED_HOSTS`).
- **Clients that can only send a fixed header** can sign in with the admin email and password (no OAuth) and refresh the token whenever they need to (`scripts/token.mjs`). Off unless `DIRECT_SIGN_IN=on`.
- **Analytics through the same connection.** The site reports its own visits (no cookies, no outside service), and the MCP tools report traffic, sources (including AI assistants), engagement, enquiries, real-visitor speed, broken links, an SEO check of every page, and Google search data when Search Console is connected.
- **Tools and scripts** can also use a personal API key.

It runs on VRM's own hosting, next to the website. It needs **Node.js 20 or newer**. The default file store needs no npm packages; admin sign-in and the SQL store use `mssql` and `bcryptjs` (`npm install` in this folder).

## How it works

```
 assistant ──(MCP + admin sign-in or API key)──> /api/content/mcp ──> content store (JSON files or SQL Server)
                                                    │
                                    on publish ─────┴──> web root: articles/<id>/index.html,
                                                                    sitemap-content.xml, uploads/
 website (browser) ──> /api/content/public/article ──> published articles, merged into /articles/
```

- **Review first.** A *writer* saves drafts and submits them for review. Only a *publisher* (every website admin, and anyone with a publisher key) publishes, and publishing re-runs every check (length, description, headings, dates, images on the site, links). Prices and certifications are flagged for VRM to confirm.
- **Real pages for search.** The site is a set of static pages on IIS. Publishing an article writes `articles/<id>/index.html` from the site's own page shell, with the title, description, canonical URL, Open Graph tags and Article structured data baked in, and lists it in `sitemap-content.xml`. Unpublishing removes both. A page that came from the git repo is never overwritten: an id that clashes is refused.
- **Deploy-safe.** Generated pages carry a marker and live outside git. After each site deploy the API notices the new page shell and rebuilds its pages, so they always point at the current scripts (checked every 2 minutes and at start-up).
- **Products and downloads** are stored, checked, reviewed and served at `/api/content/public/product` and `/api/content/public/download`. Showing them on the product and download pages is the next site update (those pages are still built from data inside the site code).
- Every write is logged to `audit.jsonl` (who, what, when; never the key).

## Admin sign-in (OAuth)

Any account in `dbo.AdminUsers` (the table the website's `/login` page and `server.js` use) can connect an assistant:

1. In the assistant, add a connector with the URL `https://content.vrmstructures.in/api/content/mcp`.
2. The assistant opens a VRM sign-in page that says which assistant is asking, what it will be able to do, and where the admin goes afterwards. The admin signs in with their website email and password.
3. The assistant is connected and acts as that admin. Every change is logged under the admin's email in `audit.jsonl`.

How it works: OAuth 2.1 with PKCE, Client ID Metadata Documents (how Nunnarivu and newer clients identify themselves: the client id is the https URL of a JSON document listing its name and return addresses), dynamic client registration for the rest, and the discovery documents the MCP authorization spec asks for (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`). Passwords are checked against the same bcrypt hashes and are never stored. Tested with the official MCP client SDK.

- **Nothing new to store.** Registrations, codes and tokens are sealed (AES-256-GCM) with `OAUTH_SECRET`; no table or folder is needed.
- **Lifetimes.** Access tokens last 1 hour and renew themselves; a connection stays signed in for 30 days from its last use.
- **Disconnecting.** Changing an admin's password signs out every assistant that admin connected (within a minute). Deleting the admin does the same. Changing `OAUTH_SECRET` signs out everyone.
- **Client documents are fetched safely.** https on the default port only, public addresses only (checked at connect time), no redirects, 5 seconds, 64 KB, cached 10 minutes.
- **Limits.** 8 wrong passwords for one email (or 30 from one address) locks sign-in for 15 minutes. The sign-in page cannot be framed by another site, and only https, loopback (desktop apps) and app-scheme return addresses are accepted.
- **Role.** Admins are publishers. Set `ADMIN_ROLE=writer` to make assistants connected by admins draft-only.
- **Which apps.** Only apps whose client id and return addresses are on `OAUTH_ALLOWED_HOSTS` can connect. The default is `nunna.cyberfreezedev.com` (Nunnarivu). Others are refused at registration and on the sign-in page, and their client documents are never fetched. Add hosts separated by commas (`claude.ai,chatgpt.com`), or `*` for any app (which also allows desktop apps on this computer's loopback address).

## Sign-in without OAuth (and refreshing on demand)

Off by default (only Nunnarivu connects for now). Turn on with `DIRECT_SIGN_IN=on`. For a client that cannot run the OAuth sign-in and can only send a header, an admin signs in with email and password and gets the same tokens:

```
POST /api/content/auth/token   {"email": "...", "password": "..."}   -> access_token (1 hour), refresh_token (30 days)
POST /api/content/auth/token   {"refresh_token": "..."}              -> a new pair, at any time
```

Refreshing works whenever the caller wants, not only after the access token expired, and each refresh gives a new 30 days. The same attempt limits apply. Web pages cannot call it (no CORS). Changing the admin's password ends these sign-ins too.

`scripts/token.mjs` does this from the admin's own computer, with nothing to install:

```
node token.mjs sign-in https://content.vrmstructures.in/api/content you@vrmstructures.in   # asks for the password once
node token.mjs header     # {"Authorization":"Bearer ..."}, refreshed first if under 5 minutes are left
node token.mjs token      # only the access token
node token.mjs refresh    # refresh now
node token.mjs sign-out
```

Clients that can run a command for their headers can call it on every connection, e.g. `"headersHelper": "node /path/to/token.mjs header"` in the server's entry of an `.mcp.json`.

## Analytics and SEO through MCP

**What is collected.** `src/lib/siteStats.ts` in the site sends, as beacons that never slow a page:
- a page view per page, with where the visit came from (search engine, AI assistant, social, referring site, `utm_` campaign tags) and the page title;
- time the page was actually on screen, and how far down it was scrolled;
- enquiries: WhatsApp, call and email clicks, form hand-offs (the same `generate_lead` events GA4 gets), and PDF downloads;
- real-visitor speed of the landing page: Core Web Vitals LCP, INP, CLS, plus FCP and TTFB;
- visits to addresses that don't exist (from the 404 page).

**Privacy.** No cookies, no IP address stored, no personal data. A visitor is a hash of IP, browser and a random salt for the day, and the salt is deleted the next day, so visitors cannot be traced or followed across days. Bots and crawlers are dropped. Only the live site's pages can report (`Origin` must be `SITE_URL`). Data is kept for 400 days in `ANALYTICS_DIR` (default `CONTENT_DIR/analytics`), one file per day.

**Tools.**
- `vrm_analytics`, with `report`:
  - `overview`: views, visitors, sessions, engaged time, bounce rate, leads and conversion rate, change against the previous period, top pages, channels, devices, daily trend, Core Web Vitals;
  - `pages`: per page, views, entrances, bounce and exit rate, engaged time, scroll depth, leads and speed;
  - `page`: one page in depth, including where visitors came from and where they went next;
  - `sources`: channels, referrers, AI assistants and campaigns, with conversion rates;
  - `performance`: Core Web Vitals at the 75th percentile, mobile against desktop, and the slowest pages;
  - `leads`: enquiries by method, form, page and channel;
  - `not_found`: broken addresses visitors hit, which are candidates for redirects;
  - `audience`: devices, browsers, OS, time zones, languages and screen widths;
  - `realtime`: the last 30 minutes.
- `vrm_seo_audit`: reads the built HTML of every page and the sitemaps. Lists missing, long, short or duplicate titles and descriptions; canonical links; H1s and heading order; thin content; images without alt text; structured data; `og:image`; pages missing from the sitemap; orphan pages; noindex conflicts; robots.txt. Ranked by traffic.
- `vrm_search_console`: Google searches the site appears for, with clicks, impressions, CTR and position, by query, page, country, device and date. The `opportunities` report lists searches ranked 4 to 20, and top-5 rankings with low clicks. Needs `GSC_SERVICE_ACCOUNT_FILE` (below). Search Console is the only source for this: it happens on Google before the visit.

**Search Console setup (optional).** No access to the server is needed; a publisher does it from their own computer.
1. Google Cloud console: create a service account with **no roles** (it needs none; access is granted in Search Console) and download its JSON key. Enable the "Google Search Console API" in that project.
2. Search Console > Settings > Users and permissions: add the service account's email as a user. Restricted is enough.
3. `node content-api/scripts/search-console.mjs connect key.json --api https://content.vrmstructures.in/api/content` with a publisher key in `VRM_CONTENT_KEY` (or after `token.mjs sign-in`). The API signs in to Google with the key before saving it, keeps it in `SETTINGS_DIR` (default `CONTENT_DIR\settings`, outside `httpdocs`) and never sends it back. `status` and `disconnect` do what they say. Steps 2 and 3 can happen in either order.

Alternatively the server can name a key file with `GSC_SERVICE_ACCOUNT_FILE`; that one wins and cannot be changed through the API.

## Tools (MCP)

| Tool | Who | What it does |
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

- `POST /mcp`: the MCP endpoint. Every request needs a token (admin sign-in) or an API key; without one it answers `401` with `WWW-Authenticate: Bearer resource_metadata=...`, which starts the sign-in in MCP clients. 120 requests a minute per person.
- `GET /oauth/authorize` (sign-in page), `POST /oauth/token`, `POST /oauth/register`: admin sign-in.
- `POST /auth/token`: sign-in and refresh without OAuth (when `DIRECT_SIGN_IN=on`).
- `POST /collect`: the site's analytics beacons. Only from `SITE_URL`; 16 KB; bots dropped.
- `GET|PUT|DELETE /settings/search-console`: connect Search Console with a service account key (publishers only; the key is never returned).
- `GET /.well-known/oauth-protected-resource[/api/content/mcp]` and `GET /.well-known/oauth-authorization-server`: discovery, at the **root of the host**.
- `GET /public/article|product|download`: published records, for the website. No key. CORS allows `SITE_URL`.
- `GET /health`: `{ "ok": true, "store": "FileStore" }`.

## Settings (environment variables)

Set them in Plesk (Node.js > Custom environment variables) or in `content-api/.env` on the server (never committed; `.env*` is in `.gitignore`).

| Variable | Example | Purpose |
|---|---|---|
| `CONTENT_API_URL` | `https://content.vrmstructures.in/api/content` | Public address of the API. Needed for admin sign-in |
| `OAUTH_SECRET` | 64 random characters | Seals sign-in tokens. At least 32 characters. If unset, `ADMIN_SESSION_SECRET` (from `server.js`) is used |
| `SQL_SERVER`, `SQL_DATABASE`, `SQL_USER`, `SQL_PASSWORD` | | The database with `dbo.AdminUsers`, as for `server.js` (also `SQL_PORT`, `SQL_ENCRYPT`, `SQL_TRUST_SERVER_CERTIFICATE`). Needed for admin sign-in |
| `ADMIN_ROLE` | `publisher` | Optional: `writer` makes admin-connected assistants draft-only |
| `ADMIN_SIGN_IN` | `off` | Optional: turns admin sign-in off (API keys keep working) |
| `OAUTH_ALLOWED_HOSTS` | `nunna.cyberfreezedev.com` | Apps allowed to connect, by host, comma-separated; `*` for any. Default: Nunnarivu only |
| `DIRECT_SIGN_IN` | `on` | Optional: allows sign-in without OAuth (`/auth/token`, `scripts/token.mjs`). Default off |
| `ANALYTICS_DIR` | | Optional: where analytics are kept. Default `CONTENT_DIR\analytics` (outside `httpdocs`) |
| `ANALYTICS_TZ`, `ANALYTICS_DAYS` | `Asia/Kolkata`, `400` | Optional: the time zone days are counted in, and how many days are kept |
| `GSC_SERVICE_ACCOUNT_FILE`, `GSC_SITE` | | Optional: Search Console service account key (outside `httpdocs`) and property. Usually not needed: install the key through the API instead |
| `SETTINGS_DIR` | | Optional: where a key installed through the API is kept. Default `CONTENT_DIR\settings` |
| `CONTENT_API_KEYS` | `sai:publisher:9f2c…;writer-bot:writer:41ab…` | Optional with admin sign-in. One entry per key: `label:role:sha256`. Make entries with the script below |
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
2. On the subdomain, open **Node.js**, enable it, Node 20+, Application root `httpdocs/content-api`, Application startup file `start.cjs`, then **NPM install** (installs `mssql` and `bcryptjs` from `package.json`).
3. Add the environment variables above. Create the `CONTENT_DIR` folder outside `httpdocs` and give the subscription's user modify rights on it and on `httpdocs` (Plesk > Hosting Settings > Additional write/modify permissions).
4. Restart the app and open `https://content.vrmstructures.in/api/content/health`, then `https://content.vrmstructures.in/.well-known/oauth-authorization-server` (admin sign-in is on when this returns JSON; the start-up log names any missing setting). Then check that `https://content.vrmstructures.in/.env`, `/src/app.mjs` and `/README.md` return 404 (IIS has no MIME type for them by default; if any of them loads, add the `hiddenSegments` and `fileExtensions` rules from `iis/web.config.example`). Prefer Plesk's environment-variable screen over a `.env` file for the keys.
5. Build the site with `VITE_CONTENT_API=https://content.vrmstructures.in/api/content` (one line in `.env.production`; not a secret), so the Articles page reads from the subdomain.
6. Add `Sitemap: https://vrmstructures.in/sitemap-content.xml` to `robots.txt` and submit it in Search Console once the first article is published.

**B. Same domain, under `/api/content`**: run it with iisnode on the main site and route `/api/content/*` to `content-api/start.cjs` (see `iis/web.config.example`; needs the URL Rewrite module). The main `web.config` hides the `content-api` folder from the web; that rule must be relaxed for the handler, and `/.well-known/oauth-protected-resource*` and `/.well-known/oauth-authorization-server` must also reach the app (the rule in `iis/web.config.example` covers both). No `VITE_CONTENT_API` needed.

**C. Any always-on Node process** (e.g. a Windows service on port 3002) behind an IIS reverse proxy (ARR) for `/api/content`. `node content-api/server.mjs`.

Git deploys keep working: the API only writes files that are not in the repo (`articles/<new-id>/`, `uploads/`, `sitemap-content.xml`, all git-ignored). Plesk's git deployment must not be set to remove files that are not in the repo.

## Connecting a client

**With admin sign-in (URL only).** Server URL `https://content.vrmstructures.in/api/content/mcp` (option A):

- **Nunnarivu (allowed by default):** add a connector with the URL, then Sign in. Nunnarivu identifies itself with its client id document; no setup on this side.
- The clients below connect the same way once their host is added to `OAUTH_ALLOWED_HOSTS` (claude.ai: `claude.ai`; ChatGPT: `chatgpt.com`; desktop apps and editors: `*`).
- **claude.ai / Claude Desktop:** Settings > Connectors > Add custom connector, paste the URL, then Connect and sign in.
- **ChatGPT:** Settings > Apps & Connectors (developer mode) > Create, paste the URL, authentication OAuth, then sign in.
- **Claude Code:** `claude mcp add --transport http vrm-content https://content.vrmstructures.in/api/content/mcp`, then `/mcp` and choose Authenticate.
- **Cursor, VS Code:** add the URL as a remote (HTTP) MCP server; the editor opens the sign-in page.

**With a header only (no OAuth).** Sign in once with `scripts/token.mjs`, then give the client the output of `node token.mjs header` (or let it run that command, as above).

**With an API key.** Same URL, header `Authorization: Bearer <key>`:

```
<client> mcp add --transport http vrm-content https://content.vrmstructures.in/api/content/mcp --header "Authorization: Bearer <key>"
```

## Tests

```
node --test content-api/test/*.test.mjs
```

Covers analytics (beacon, privacy, bots, origins, source classification, every report, period comparison), the SEO check (on test pages and on the real built pages), Search Console (service account signing, reports, opportunities, installing the key through the API), only-Nunnarivu by default, admin sign-in end to end (discovery, Nunnarivu's client id document, refused and unreachable documents, the public-address fence, sign-in and refresh without OAuth, `scripts/token.mjs`, registration, sign-in page, wrong password, PKCE, code replay, refresh, password change signing assistants out, attempt limits, client secrets, forged tokens, writer role, the bcrypt check against `dbo.AdminUsers`) and: 401 before dispatch, writer vs publisher, checks blocking publish, page and sitemap written and removed, HTML escaping, clash with an existing page, upload type and size checks, products and downloads, bad requests, the SQL store, and rebuilding pages after a deploy.

## Open questions for the hosting

1. Does the Plesk plan have the **Node.js** extension (with iisnode)? Which Node version?
2. Option A (subdomain), B (same domain) or C (service + reverse proxy)?
3. Is the **URL Rewrite** module installed? (Needed for B; also lets old links redirect in one step.)
4. Can the subscription user get **write access** to `httpdocs` and to a folder outside it for `CONTENT_DIR`?
5. Admin sign-in reads `dbo.AdminUsers`. Is that SQL Server database live on the hosting, with the admins' accounts in it? Server, database name and a login the app can use. And store content in **files** (default, simplest backups) or in the same database (run `migrations/001-cms-content.sql`)?
6. Is the Plesk git deployment set to **keep** files that are not in the repo?
7. Should assistants connected by admins publish directly (default), or only draft (`ADMIN_ROLE=writer`)? Does any tool or script need its own API key?
