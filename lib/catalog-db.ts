import { neon } from "@neondatabase/serverless";
type NeonSql = ReturnType<typeof neon>;
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const dataDir =
  process.env.CATALOG_DATA_DIR || path.join(process.cwd(), "data");

function getDatabaseUrl(): string | undefined {
  if (process.env.DATABASE_URL !== undefined) {
    const val = process.env.DATABASE_URL.trim();
    return val.length > 0 ? val : undefined;
  }
  const envLocalPath = path.join(process.cwd(), ".env.local");
  if (existsSync(envLocalPath)) {
    const match = readFileSync(envLocalPath, "utf8").match(
      /^DATABASE_URL=(.+)$/m,
    );
    if (match) return match[1].trim();
  }
  return undefined;
}

const databaseUrl = getDatabaseUrl();
export const isPostgres = Boolean(databaseUrl);

let neonSql: NeonSql | null = null;
let sqliteDb: DatabaseSync | null = null;

let initialized = false;
let initPromise: Promise<void> | null = null;

export async function ensureDb(): Promise<void> {
  if (initialized) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    if (databaseUrl) {
      neonSql ??= neon(databaseUrl);
    } else if (!sqliteDb) {
      if (process.env.VERCEL)
        throw new Error("Set DATABASE_URL for the deployed product registry.");
      mkdirSync(dataDir, { recursive: true });
      sqliteDb = new DatabaseSync(path.join(dataDir, "catalog.sqlite"));
      sqliteDb.exec("PRAGMA journal_mode = WAL;");
      sqliteDb.exec("PRAGMA foreign_keys = ON;");
      sqliteDb.exec("PRAGMA busy_timeout = 10000;");
    }
    if (isPostgres && neonSql) {
      const statements = [
        `CREATE TABLE IF NOT EXISTS categories (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          name_key TEXT NOT NULL UNIQUE
        )`,
        `CREATE TABLE IF NOT EXISTS products (
          id BIGSERIAL PRIMARY KEY,
          public_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          sku TEXT NOT NULL,
          sku_key TEXT NOT NULL UNIQUE,
          category_id TEXT NOT NULL REFERENCES categories(id),
          brand TEXT NOT NULL DEFAULT '',
          model TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '',
          images TEXT NOT NULL DEFAULT '[]',
          manufacturing_date TEXT NOT NULL DEFAULT '',
          website_url TEXT NOT NULL,
          zone TEXT NOT NULL DEFAULT '',
          division TEXT NOT NULL DEFAULT '',
          station_details TEXT NOT NULL DEFAULT '',
          elb_type TEXT NOT NULL DEFAULT '',
          part_name TEXT NOT NULL DEFAULT '',
          lc_gate_no TEXT NOT NULL DEFAULT '',
          version_no TEXT NOT NULL DEFAULT '',
          machine_no TEXT NOT NULL DEFAULT '',
          pedestal_no TEXT NOT NULL DEFAULT '',
          locking_no TEXT NOT NULL DEFAULT '',
          date_of_supply TEXT NOT NULL DEFAULT '',
          date_of_installation TEXT NOT NULL DEFAULT '',
          date_of_commissioning TEXT NOT NULL DEFAULT '',
          date_of_warranty_expiry TEXT NOT NULL DEFAULT '',
          under_warranty TEXT NOT NULL DEFAULT '',
          comments TEXT NOT NULL DEFAULT '',
          product_type TEXT NOT NULL DEFAULT '',
          control_panel_no TEXT NOT NULL DEFAULT '',
          folder_id TEXT NOT NULL DEFAULT '',
          service_records TEXT NOT NULL DEFAULT '[]',
          technical_notes TEXT NOT NULL DEFAULT '[]',
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
          updated_at TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        )`,
        `CREATE TABLE IF NOT EXISTS folders (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          name_key TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        )`,
        `CREATE TABLE IF NOT EXISTS admins (
          id INTEGER PRIMARY KEY CHECK(id=1),
          email TEXT NOT NULL,
          password TEXT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS sessions (
          token TEXT PRIMARY KEY,
          expires BIGINT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS login_attempts (
          key TEXT PRIMARY KEY,
          attempts INTEGER NOT NULL,
          reset_at BIGINT NOT NULL
        )`,
        `CREATE TABLE IF NOT EXISTS imports (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          result TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
        )`,
      ];

      for (const stmt of statements) {
        await neonSql.query(stmt);
      }

      // Safe migration for additional columns if table already existed in Postgres
      const pgColumns = [
        "zone", "division", "station_details", "elb_type", "part_name",
        "lc_gate_no", "version_no", "machine_no", "pedestal_no", "locking_no",
        "date_of_supply", "date_of_installation", "date_of_commissioning",
        "date_of_warranty_expiry", "under_warranty", "comments",
        "product_type", "control_panel_no", "power_pack_no", "folder_id"
      ];
      for (const col of pgColumns) {
        try {
          await neonSql.query(`ALTER TABLE products ADD COLUMN IF NOT EXISTS ${col} TEXT NOT NULL DEFAULT ''`);
        } catch {}
      }
      try {
        await neonSql.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS service_records TEXT NOT NULL DEFAULT '[]'");
        await neonSql.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS technical_notes TEXT NOT NULL DEFAULT '[]'");
      } catch {}

      // Automatically migrate data from SQLite if local sqlite exists and Neon is empty
      const sqliteFile = path.join(dataDir, "catalog.sqlite");
      if (existsSync(sqliteFile)) {
        try {
          const localSqlite = new DatabaseSync(sqliteFile, { readOnly: true });
          const adminRow = localSqlite
            .prepare("SELECT id, email, password FROM admins WHERE id=1")
            .get() as
            { id: number; email: string; password: string } | undefined;

          if (adminRow) {
            const neonAdmins = (await neonSql.query(
              "SELECT id FROM admins WHERE id=1",
            )) as unknown[];
            if (neonAdmins.length === 0) {
              await neonSql.query(
                "INSERT INTO admins (id, email, password) VALUES (1, $1, $2)",
                [adminRow.email, adminRow.password],
              );
              console.log(
                `[catalog-db] Migrated local admin (${adminRow.email}) to Neon PostgreSQL.`,
              );
            }
          }

          // Also migrate categories if none exist in Neon
          const localCategories = localSqlite
            .prepare("SELECT id, name, name_key FROM categories")
            .all() as { id: string; name: string; name_key: string }[];
          if (localCategories.length > 0) {
            const neonCats = (await neonSql.query(
              "SELECT id FROM categories LIMIT 1",
            )) as unknown[];
            if (neonCats.length === 0) {
              for (const c of localCategories) {
                await neonSql.query(
                  "INSERT INTO categories (id, name, name_key) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
                  [c.id, c.name, c.name_key],
                );
              }
              console.log(
                `[catalog-db] Migrated ${localCategories.length} categories to Neon PostgreSQL.`,
              );
            }
          }

          localSqlite.close();
        } catch (migErr) {
          console.warn("[catalog-db] SQLite migration check skipped:", migErr);
        }
      }
    } else if (sqliteDb) {
      sqliteDb.exec(`
        CREATE TABLE IF NOT EXISTS categories (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS products (
          id INTEGER PRIMARY KEY AUTOINCREMENT, public_id TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL, sku TEXT NOT NULL, sku_key TEXT NOT NULL UNIQUE,
          category_id TEXT NOT NULL REFERENCES categories(id), brand TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
          description TEXT NOT NULL DEFAULT '', images TEXT NOT NULL DEFAULT '[]', manufacturing_date TEXT NOT NULL DEFAULT '',
          website_url TEXT NOT NULL,
          zone TEXT NOT NULL DEFAULT '', division TEXT NOT NULL DEFAULT '', station_details TEXT NOT NULL DEFAULT '',
          elb_type TEXT NOT NULL DEFAULT '', part_name TEXT NOT NULL DEFAULT '', lc_gate_no TEXT NOT NULL DEFAULT '',
          version_no TEXT NOT NULL DEFAULT '', machine_no TEXT NOT NULL DEFAULT '', pedestal_no TEXT NOT NULL DEFAULT '',
          locking_no TEXT NOT NULL DEFAULT '', date_of_supply TEXT NOT NULL DEFAULT '', date_of_installation TEXT NOT NULL DEFAULT '',
          date_of_commissioning TEXT NOT NULL DEFAULT '', date_of_warranty_expiry TEXT NOT NULL DEFAULT '',
          under_warranty TEXT NOT NULL DEFAULT '', comments TEXT NOT NULL DEFAULT '',
          product_type TEXT NOT NULL DEFAULT '', control_panel_no TEXT NOT NULL DEFAULT '',
          folder_id TEXT NOT NULL DEFAULT '',
          service_records TEXT NOT NULL DEFAULT '[]',
          technical_notes TEXT NOT NULL DEFAULT '[]',
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
        CREATE TABLE IF NOT EXISTS admins (id INTEGER PRIMARY KEY CHECK(id=1), email TEXT NOT NULL, password TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS login_attempts (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, reset_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS imports (id TEXT PRIMARY KEY, kind TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
      `);

      const sqliteCols = [
        "zone", "division", "station_details", "elb_type", "part_name",
        "lc_gate_no", "version_no", "machine_no", "pedestal_no", "locking_no",
        "date_of_supply", "date_of_installation", "date_of_commissioning",
        "date_of_warranty_expiry", "under_warranty", "comments",
        "product_type", "control_panel_no", "power_pack_no", "folder_id"
      ];
      for (const col of sqliteCols) {
        try {
          sqliteDb.exec(`ALTER TABLE products ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
        } catch {}
      }
      try {
        sqliteDb.exec("ALTER TABLE products ADD COLUMN service_records TEXT NOT NULL DEFAULT '[]'");
      } catch {}
      try {
        sqliteDb.exec("ALTER TABLE products ADD COLUMN technical_notes TEXT NOT NULL DEFAULT '[]'");
      } catch {}
    }
    // Units of a Hydraulic Lifting Barrier have their own types (HLB ...), separate from ELB units.
    const hlbMigration = [
      "UPDATE products SET name=CASE WHEN name=product_type THEN 'HLB ' || product_type ELSE name END, product_type='HLB ' || product_type WHERE elb_type='Hydraulic Lifting Barrier' AND product_type IN ('Pedestal Unit','Locking Unit','Control Panel Unit')",
      "UPDATE products SET name=CASE WHEN name=product_type THEN 'HLB Power Pack Unit' ELSE name END, product_type='HLB Power Pack Unit' WHERE product_type='Power Pack Unit'",
    ];
    for (const stmt of hlbMigration) {
      if (isPostgres && neonSql) await neonSql.query(stmt);
      else sqliteDb!.exec(stmt);
    }
    await (isPostgres && neonSql
      ? neonSql.query(
          "CREATE TABLE IF NOT EXISTS product_images (filename TEXT PRIMARY KEY, content TEXT NOT NULL)",
        )
      : sqliteDb!.exec(
          "CREATE TABLE IF NOT EXISTS product_images (filename TEXT PRIMARY KEY, content TEXT NOT NULL)",
        ));
    initialized = true;
  })();

  try {
    await initPromise;
  } finally {
    // A temporary connection failure must not poison this server instance.
    initPromise = null;
  }
}

function adaptSqlForSqlite(
  sql: string,
  params: unknown[],
): { sql: string; params: unknown[] } {
  const sqliteParams: unknown[] = [];
  let sqliteSql = sql.replace(/\$(\d+)\b/g, (_, indexStr) => {
    const idx = parseInt(indexStr, 10) - 1;
    sqliteParams.push(params[idx]);
    return "?";
  });
  sqliteSql = sqliteSql.replace(/\bILIKE\b/gi, "LIKE");
  sqliteSql = sqliteSql.replace(
    /\bNOW\(\)/gi,
    "(strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
  );
  return { sql: sqliteSql, params: sqliteParams };
}

export async function query<T = any>(
  sqlText: string,
  params: unknown[] = [],
): Promise<T[]> {
  await ensureDb();
  if (isPostgres && neonSql) {
    const res = await neonSql.query(sqlText, params);
    return res as T[];
  }

  const { sql, params: p } = adaptSqlForSqlite(sqlText, params);
  return sqliteDb!.prepare(sql).all(...(p as any[])) as T[];
}

/**
 * Execute a query returning a single row or undefined.
 */
export async function queryOne<T = any>(
  sqlText: string,
  params: unknown[] = [],
): Promise<T | undefined> {
  await ensureDb();
  if (isPostgres && neonSql) {
    const res = (await neonSql.query(sqlText, params)) as any[];
    return (res[0] as T) ?? undefined;
  }

  const { sql, params: p } = adaptSqlForSqlite(sqlText, params);
  return (sqliteDb!.prepare(sql).get(...(p as any[])) as T) ?? undefined;
}

/**
 * Execute a mutation query (INSERT, UPDATE, DELETE).
 */
export async function execute(
  sqlText: string,
  params: unknown[] = [],
): Promise<{ rowCount: number }> {
  await ensureDb();
  if (isPostgres && neonSql) {
    const res = await neonSql.query(sqlText, params);
    return { rowCount: Array.isArray(res) ? res.length : 1 };
  }

  const { sql, params: p } = adaptSqlForSqlite(sqlText, params);
  const info = sqliteDb!.prepare(sql).run(...(p as any[]));
  return { rowCount: Number(info.changes) };
}

export { sqliteDb as db };
