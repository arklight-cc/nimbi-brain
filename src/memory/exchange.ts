/**
 * Exporting memory (decided with the owner 2026-11-24): the conversation log and memory in one JSON file that
 * people can read, with every row as it is, the vectors too (with the embedding model they were made with), so
 * an import gives back exactly the same recall. Full-text indexes are left out and made again on import.
 */
import { readFileSync } from 'node:fs';
import { ConversationLog } from './log.ts';
import type { DbDump } from './sqlite.ts';
import { MemoryStore } from './store.ts';

export const EXPORT_FORMAT = 'nimbi-memory';

export type MemoryExport = {
  format: typeof EXPORT_FORMAT;
  formatVersion: 1;
  exportedAt: number;
  /** The conversation log (null when there was none). */
  log: DbDump | null;
  /** Memory (null when there was none). */
  memory: DbDump | null;
};

export function makeExport(log: ConversationLog | null, store: MemoryStore | null, now = Date.now()): MemoryExport {
  return { format: EXPORT_FORMAT, formatVersion: 1, exportedAt: now, log: log?.dump() ?? null, memory: store?.dump() ?? null };
}

/** Reads an export and checks that this code can load it (the same schema versions). */
export function readExport(file: string): MemoryExport {
  let j: Partial<MemoryExport>;
  try {
    j = JSON.parse(readFileSync(file, 'utf8')) as Partial<MemoryExport>;
  } catch (e) {
    throw new Error(`cannot read ${file} as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (j.format !== EXPORT_FORMAT || j.formatVersion !== 1) throw new Error(`${file} is not a nimbi memory export (format ${EXPORT_FORMAT}, version 1)`);
  const check = (d: DbDump | null | undefined, want: number, what: string) => {
    if (!d) return;
    if (typeof d.version !== 'number' || typeof d.tables !== 'object' || d.tables === null) throw new Error(`${file}: the ${what} part is broken`);
    if (d.version !== want) throw new Error(`${file}: the ${what} is schema version ${d.version}, this code makes ${want}`);
  };
  check(j.log, ConversationLog.schemaVersion, 'conversation log');
  check(j.memory, MemoryStore.schemaVersion, 'memory');
  return j as MemoryExport;
}

/** How many rows, for a line in the log. */
export function exportCounts(x: MemoryExport): string {
  const n = (d: DbDump | null, t: string) => d?.tables[t]?.length ?? 0;
  return `${n(x.log, 'sessions')} conversations, ${n(x.log, 'turns')} lines, ${n(x.memory, 'events')} events, ${n(x.memory, 'memories')} merged memories, ${n(x.memory, 'diary')} diary days`;
}
