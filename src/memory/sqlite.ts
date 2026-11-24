import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

export type Db = DatabaseSyncType;

/**
 * Opens Node's built-in SQLite (nothing to install, no native build).
 * It is missing before Node 22.13, which is reported in words.
 */
export async function openDb(path: string): Promise<Db> {
  // Silence only SQLite's "experimental" warning (other warnings still show)
  const emit = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    const msg = typeof w === 'string' ? w : w.message;
    if (/SQLite/i.test(msg)) return;
    return (emit as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  let mod: typeof import('node:sqlite');
  try {
    mod = await import('node:sqlite');
  } catch {
    throw new Error(`SQLite is not available in this Node.js (${process.version}). Update to Node.js 22.13 or later (preferably the latest 22 or 24).`);
  } finally {
    process.emitWarning = emit;
  }
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new mod.DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
  return db;
}

/** Schema updates applied in order, counted with user_version. */
export function migrate(db: Db, steps: string[]): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < steps.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(steps[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

/** A whole database as plain data: its schema version and every row of its own tables (BLOBs as base64). */
export type DbDump = { version: number; tables: Record<string, Record<string, unknown>[]> };

type Blob = { $blob: string };
const isBlob = (v: unknown): v is Blob => typeof v === 'object' && v !== null && typeof (v as Blob).$blob === 'string';

/** The tables that hold data (full-text indexes are left out: they are made again from their tables). */
function dataTables(db: Db): string[] {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string; sql: string | null }[];
  const virtual = rows.filter((r) => /^CREATE VIRTUAL TABLE/i.test(r.sql ?? '')).map((r) => r.name);
  return rows.map((r) => r.name).filter((n) => !virtual.some((v) => n === v || n.startsWith(`${v}_`)));
}

export function dumpDb(db: Db): DbDump {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const tables: DbDump['tables'] = {};
  for (const t of dataTables(db)) {
    tables[t] = (db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]).map((r) =>
      Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? { $blob: Buffer.from(v).toString('base64') } : v])),
    );
  }
  return { version, tables };
}

/** Puts a dump into a database just made (same schema version, no rows yet). Triggers make the full-text indexes. */
export function loadDump(db: Db, d: DbDump): void {
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (d.version !== version) throw new Error(`the dump is schema version ${d.version}, this database is ${version}`);
  const known = new Set(dataTables(db));
  const unknown = Object.keys(d.tables).filter((t) => !known.has(t));
  if (unknown.length) throw new Error(`the dump has tables this database does not: ${unknown.join(', ')}`);
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    for (const [t, rows] of Object.entries(d.tables)) {
      for (const r of rows) {
        const cols = Object.keys(r);
        if (!cols.length) continue;
        const values = cols.map((c) => {
          const v = r[c];
          return isBlob(v) ? Buffer.from(v.$blob, 'base64') : (v as string | number | null);
        });
        db.prepare(`INSERT INTO "${t}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...values);
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}
