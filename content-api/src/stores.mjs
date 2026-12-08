// Two interchangeable stores for content records. Both keep the same envelope:
//   { type, id, status, data, revision, createdBy, updatedBy, createdAt, updatedAt, publishedAt, reviewNote }
//
// FileStore: one JSON file per record under CONTENT_DIR/<type>/<id>.json. Needs nothing but a folder the
//            Node process can write to (on Plesk: a folder outside httpdocs, or App_Data inside it).
// SqlStore:  the dbo.CmsContent table (migrations/001-cms-content.sql) on the SQL Server database the
//            site's server.js already uses. Needs the `mssql` package (already in package.json).
import fs from "node:fs";
import path from "node:path";

const now = () => new Date().toISOString();

function envelope(prev, { type, id, status, data, user, reviewNote }) {
  const t = now();
  return {
    type,
    id,
    status,
    data,
    revision: (prev?.revision || 0) + 1,
    createdBy: prev?.createdBy || user,
    updatedBy: user,
    createdAt: prev?.createdAt || t,
    updatedAt: t,
    publishedAt: status === "published" ? prev?.publishedAt || t : prev?.publishedAt || null,
    reviewNote: reviewNote ?? prev?.reviewNote ?? "",
  };
}

export class FileStore {
  constructor(dir) {
    this.dir = path.resolve(dir);
  }

  file(type, id) {
    // ids are validated slugs before they get here; this is a second guard against path tricks.
    if (!/^[a-z0-9-]{1,80}$/.test(id)) throw new Error("invalid id");
    return path.join(this.dir, type, `${id}.json`);
  }

  async get(type, id) {
    try {
      return JSON.parse(await fs.promises.readFile(this.file(type, id), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async list(type, { status } = {}) {
    const dir = path.join(this.dir, type);
    let names = [];
    try {
      names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith(".json"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const out = [];
    for (const n of names) {
      const rec = JSON.parse(await fs.promises.readFile(path.join(dir, n), "utf8"));
      if (!status || rec.status === status) out.push(rec);
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async put(type, id, fields) {
    const prev = await this.get(type, id);
    const rec = envelope(prev, { type, id, ...fields });
    const target = this.file(type, id);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(rec, null, 2));
    await fs.promises.rename(tmp, target);
    return rec;
  }
}

export class SqlStore {
  /** @param {{ request(): any }} pool an mssql ConnectionPool (or anything with the same request() API) */
  constructor(pool, sql) {
    this.pool = pool;
    this.sql = sql;
  }

  async get(type, id) {
    const r = await this.pool.request()
      .input("type", this.sql.NVarChar(20), type)
      .input("id", this.sql.NVarChar(80), id)
      .query("SELECT DataJson FROM dbo.CmsContent WHERE ContentType = @type AND ContentId = @id");
    return r.recordset[0] ? JSON.parse(r.recordset[0].DataJson) : null;
  }

  async list(type, { status } = {}) {
    const req = this.pool.request().input("type", this.sql.NVarChar(20), type);
    let query = "SELECT DataJson FROM dbo.CmsContent WHERE ContentType = @type";
    if (status) {
      req.input("status", this.sql.NVarChar(20), status);
      query += " AND Status = @status";
    }
    const r = await req.query(`${query} ORDER BY UpdatedAt DESC`);
    return r.recordset.map((row) => JSON.parse(row.DataJson));
  }

  async put(type, id, fields) {
    const prev = await this.get(type, id);
    const rec = envelope(prev, { type, id, ...fields });
    await this.pool.request()
      .input("type", this.sql.NVarChar(20), type)
      .input("id", this.sql.NVarChar(80), id)
      .input("status", this.sql.NVarChar(20), rec.status)
      .input("json", this.sql.NVarChar(this.sql.MAX), JSON.stringify(rec))
      .query(`MERGE dbo.CmsContent AS t
        USING (SELECT @type AS ContentType, @id AS ContentId) AS s
        ON t.ContentType = s.ContentType AND t.ContentId = s.ContentId
        WHEN MATCHED THEN UPDATE SET Status = @status, DataJson = @json, UpdatedAt = SYSUTCDATETIME()
        WHEN NOT MATCHED THEN INSERT (ContentType, ContentId, Status, DataJson) VALUES (@type, @id, @status, @json);`);
    return rec;
  }
}

let sqlConnection;
/** One SQL Server connection pool for the process, from the same variables server.js uses. */
export function sqlFromEnv(env = process.env) {
  sqlConnection ||= (async () => {
    const { default: sql } = await import("mssql");
    const [host, portPart] = String(env.SQL_SERVER || "").split(":");
    const pool = await sql.connect({
      server: host.trim(),
      database: env.SQL_DATABASE,
      user: env.SQL_USER,
      password: env.SQL_PASSWORD,
      port: Number(env.SQL_PORT || (portPart && portPart !== "0" ? portPart : 1433)),
      options: {
        encrypt: env.SQL_ENCRYPT !== "false",
        trustServerCertificate: env.SQL_TRUST_SERVER_CERTIFICATE === "true",
      },
    });
    return { pool, sql };
  })().catch((err) => { sqlConnection = undefined; throw err; });
  return sqlConnection;
}

/** Picks the store from the environment: CONTENT_STORE=sql uses SQL Server, anything else the file store. */
export async function storeFromEnv(env = process.env) {
  if (env.CONTENT_STORE === "sql") {
    const { pool, sql } = await sqlFromEnv(env);
    return new SqlStore(pool, sql);
  }
  if (!env.CONTENT_DIR) throw new Error("Set CONTENT_DIR (a folder the app can write to) or CONTENT_STORE=sql.");
  return new FileStore(env.CONTENT_DIR);
}
