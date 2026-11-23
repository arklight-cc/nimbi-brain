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
