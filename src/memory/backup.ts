/**
 * Backup points of memory (decided with the owner 2026-11-24): the conversation log and memory together, as
 * they were, to go back to. Each point is a folder <dir>/<id>/ with log.db, memory.db and point.json.
 * - Made by hand (a name, kept until removed by hand) or automatically: once a day at the first start, before
 *   going back to a point, before an import, before vectors are made with a new embedding model. Only the
 *   newest keepAuto automatic points are kept.
 * - Made while running with VACUUM INTO (a consistent copy even while the databases are in use).
 * - Going back happens when memory starts (the databases are closed then): asked for with requestRestore, done
 *   with the next start, which keeps the state just before as a point first.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConversationLog } from './log.ts';
import type { MemoryStore } from './store.ts';

export type BackupPoint = {
  id: string;
  at: number;
  /** Given by hand (empty for an automatic one). */
  name: string;
  /** Why it was made automatically (null when made by hand). */
  auto: string | null;
  bytes: number;
};

const FILES = ['log.db', 'memory.db'] as const;
const NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
const p2 = (n: number) => String(n).padStart(2, '0');
const stamp = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
};
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();

export class Backups {
  constructor(
    private readonly dir: string,
    private readonly o: { keepAuto?: number; now?: () => number } = {},
  ) {}

  private get now() {
    return (this.o.now ?? Date.now)();
  }

  /** Newest first. */
  list(): BackupPoint[] {
    if (!existsSync(this.dir)) return [];
    const out: BackupPoint[] = [];
    for (const id of readdirSync(this.dir)) {
      const info = join(this.dir, id, 'point.json');
      if (!existsSync(info)) continue;
      try {
        const j = JSON.parse(readFileSync(info, 'utf8')) as Omit<BackupPoint, 'id' | 'bytes'>;
        const bytes = FILES.reduce((n, f) => n + (existsSync(join(this.dir, id, f)) ? statSync(join(this.dir, id, f)).size : 0), 0);
        out.push({ id, at: j.at, name: j.name ?? '', auto: j.auto ?? null, bytes });
      } catch {
        // a broken point is left alone and not listed
      }
    }
    return out.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  }

  /** A point by its number in the list (1 = newest), its id or its name. */
  find(ref: string): BackupPoint | undefined {
    const all = this.list();
    const n = Number(ref);
    if (Number.isInteger(n) && n >= 1 && String(n) === ref) return all[n - 1];
    return all.find((p) => p.id === ref) ?? all.find((p) => p.name === ref);
  }

  /** Whether an automatic point of this kind was made today. */
  madeToday(auto: string): boolean {
    return this.list().some((p) => p.auto === auto && sameDay(p.at, this.now));
  }

  /** A point from the open databases. */
  create(from: { log: ConversationLog | null; store: MemoryStore | null }, o: { name?: string; auto?: string }): BackupPoint {
    return this.make(o, (dir) => {
      from.log?.backupTo(join(dir, 'log.db'));
      from.store?.backupTo(join(dir, 'memory.db'));
    });
  }

  /** A point from closed database files (with what their -wal files still hold). */
  createFromFiles(files: { log: string; memory: string }, o: { name?: string; auto?: string }): BackupPoint {
    return this.make(o, (dir) => {
      for (const [src, name] of [
        [files.log, 'log.db'],
        [files.memory, 'memory.db'],
      ] as const) {
        if (!existsSync(src)) continue;
        copyFileSync(src, join(dir, name));
        for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, join(dir, name + ext));
      }
    });
  }

  /** Puts a point's files in place of the given ones (closed). Stale -wal and -shm files are removed first. */
  restoreFiles(p: BackupPoint, files: { log: string; memory: string }): void {
    for (const [dst, name] of [
      [files.log, 'log.db'],
      [files.memory, 'memory.db'],
    ] as const) {
      for (const ext of ['-wal', '-shm']) rmSync(dst + ext, { force: true });
      const src = join(this.dir, p.id, name);
      if (existsSync(src)) {
        copyFileSync(src, dst);
        for (const ext of ['-wal', '-shm']) if (existsSync(src + ext)) copyFileSync(src + ext, dst + ext);
      } else rmSync(dst, { force: true });
    }
  }

  /** Asks to go back to a point at the next start. */
  requestRestore(p: BackupPoint): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, 'restore.json'), JSON.stringify({ id: p.id }));
  }

  /** Asks to import an export at the next start (a copy is kept here until then). */
  requestImport(file: string): void {
    mkdirSync(this.dir, { recursive: true });
    copyFileSync(file, join(this.dir, 'import.json'));
  }

  /** The export to import now, if one was asked for (the caller removes the file once done). */
  takeImport(): string | null {
    const f = join(this.dir, 'import.json');
    return existsSync(f) ? f : null;
  }

  /** The point asked for (once; the request is removed). */
  takeRestore(): string | null {
    const f = join(this.dir, 'restore.json');
    if (!existsSync(f)) return null;
    try {
      return (JSON.parse(readFileSync(f, 'utf8')) as { id?: string }).id ?? null;
    } catch {
      return null;
    } finally {
      rmSync(f, { force: true });
    }
  }

  private make(o: { name?: string; auto?: string }, write: (dir: string) => void): BackupPoint {
    const name = o.name ?? '';
    if (name && !NAME.test(name)) throw new Error(`a point name is letters, digits, _ and -, up to 40 (got "${name}")`);
    if (name && this.list().some((p) => p.name === name)) throw new Error(`there is a point named "${name}" already`);
    const at = this.now;
    const base = `${stamp(at)}${name ? `-${name}` : o.auto ? `-${o.auto}` : ''}`;
    let id = base;
    for (let i = 2; existsSync(join(this.dir, id)); i++) id = `${base}-${i}`;
    const dir = join(this.dir, id);
    mkdirSync(dir, { recursive: true });
    try {
      write(dir);
      writeFileSync(join(dir, 'point.json'), JSON.stringify({ at, name, auto: o.auto ?? null }));
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    this.prune();
    return this.list().find((p) => p.id === id)!;
  }

  /** Only the newest keepAuto automatic points stay; named ones are never removed here. */
  private prune(): void {
    const keep = this.o.keepAuto ?? 14;
    for (const p of this.list()
      .filter((x) => x.auto)
      .slice(keep))
      rmSync(join(this.dir, p.id), { recursive: true, force: true });
  }
}
