/**
 * Looking at the log and memory by hand, and extracting or organizing now (the old log:show, memory:show,
 * memory:extract and memory:organize, as commands of the running core: the databases are already open).
 */
import type { EmbedService, LlmProvider, ModuleContext } from '@arklight/nimbi-kernel';
import { extractPending, type ExtractReport, type MemoryWords } from './extract.ts';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Backups } from './backup.ts';
import { exportCounts, makeExport, readExport } from './exchange.ts';
import type { ConversationLog, TurnRow } from './log.ts';
import { organizeMemories, type OrganizeReport } from './organize.ts';
import type { MemoryStore } from './store.ts';
import { syncVectors } from './vectors.ts';

const p2 = (n: number) => String(n).padStart(2, '0');
const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const day = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} (${WEEK[d.getDay()]})`;
};
const time = (t: number) => {
  const d = new Date(t);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
};
const when = (t: number) => {
  const d = new Date(t);
  return `${d.getMonth() + 1}/${d.getDate()} (${WEEK[d.getDay()]}) ${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
const minutes = (a: number, b: number) => Math.max(1, Math.round((b - a) / 60_000));

/** One line of the log. */
export function turnLine(t: TurnRow, names: Record<string, string> = {}): string {
  const who =
    t.role === 'user' ? `${(t.speaker_id && names[t.speaker_id]) || 'owner'}${t.source === 'text' ? ' (text)' : ''}` : t.role === 'assistant' ? 'her' : 'event';
  const tags: string[] = [];
  if (t.kind && t.kind !== 'turn') tags.push(t.kind === 'stop_command' ? 'stop word' : t.kind);
  if (t.interrupted) tags.push('cut off');
  if (t.header) {
    const h = JSON.parse(t.header) as { move?: string; mood?: string };
    tags.push(`${h.move}, ${h.mood}`);
  }
  if (t.memory_excluded) tags.push('not for memory');
  return `[${time(t.started_at)}] ${who}${tags.length ? ` (${tags.join('; ')})` : ''} "${t.text}"`;
}

export function reportLines(r: ExtractReport): string[] {
  const lines = [`conversation ${r.sessionId} (${r.turns} lines)`];
  for (const e of r.events) {
    lines.push(`  event ${e.id} "${e.topic}"${e.open ? ' (going on)' : ''}`);
    lines.push(`    summary: ${e.summary}`);
    if (e.details.length) lines.push(`    details: ${e.details.join(', ')}`);
    for (const q of e.quotes) lines.push(`    said by ${q.speaker === 'user' ? 'the owner' : 'her'}: "${q.text}"${q.replyTo ? ` (to "${q.replyTo}")` : ''}`);
    if (e.open && e.openNote) lines.push(`    going on: ${e.openNote}`);
  }
  const mark = { added: '', updated: ' (changed)', same: ' (no change)', candidate: ' (a guess, a candidate)', promoted: ' (a guess, confirmed)', ignored: ' (already known)' } as const;
  for (const f of r.facts) lines.push(`  ${f.subject === 'character' ? 'about her' : 'fact'} ${f.key} = ${f.short}${mark[f.change]}`);
  for (const id of r.closed) lines.push(`  story over: ${id}`);
  for (const s of r.skipped) lines.push(`  not remembered [${s.turnFrom}-${s.turnTo}]: ${s.reason}`);
  for (const d of r.dropped) lines.push(`  output dropped: ${d}`);
  if (r.retried) lines.push('  asked again once for broken summary rules');
  for (const v of r.violations) lines.push(`  still broken: ${v}`);
  return lines;
}

const organized = (o: OrganizeReport) =>
  `organized: ${o.joined} into a story, ${o.newStories} new stories${o.newKinds.length ? `, new kinds ${o.newKinds.join(', ')}` : ''}, merged again: ${o.rebuilt.length ? o.rebuilt.join(', ') : 'none'}${o.removed ? `, ${o.removed} kinds gone` : ''}`;

export type MemoryCommandDeps = {
  log: ConversationLog | null;
  store: MemoryStore | null;
  words: MemoryWords | null;
  llm: LlmProvider | null;
  embed: EmbedService | null;
  modelId: () => Promise<string | null>;
  names: Record<string, string>;
  extractChars: number;
  sessionGapMs: number;
  /** Her character for the feelings (when they are on). */
  character?: string;
  /** Shared with the background run, so the same lines are never extracted twice at once. */
  lock: { busy: boolean };
  backups: Backups;
  /** The open databases now. */
  current: () => { log: ConversationLog | null; store: MemoryStore | null };
  /** Where exports go when no file is given. */
  exportDir: string;
  now: () => number;
};

const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;

export function registerMemoryCommands(ctx: ModuleContext, d: MemoryCommandDeps): void {
  ctx.commands.register({
    name: 'log',
    usage: 'log [list | people | <n> | <conversation id>]',
    summary: 'show the conversation log (the latest conversation; list: all, newest first; people: who she has met, id and name)',
    permission: 'memory',
    run: ({ args, out }) => {
      if (!d.log) throw new Error('there is no conversation log');
      const arg = args[0] ?? '1';
      if (arg === 'people') {
        // the same table keeps channels' names under "ch:..."
        for (const [id, name] of Object.entries(d.log.people())) if (!id.includes(':')) out(`${id}\t${name}`);
        return;
      }
      const sessions = d.log.sessions(arg === 'list' ? 50 : 200);
      if (!sessions.length) return void out('nothing in the log yet');
      if (arg === 'list') {
        sessions.forEach((s, i) =>
          out(`${String(i + 1).padStart(3)}. ${day(s.started_at)} ${time(s.started_at)}-${time(s.last_at)} (about ${minutes(s.started_at, s.last_at)} min, ${s.turns} lines)${s.ended_at ? '' : ' <- going on'}`),
        );
        return;
      }
      const n = Number(arg);
      const s = Number.isInteger(n) && n >= 1 ? sessions[n - 1] : sessions.find((x) => x.id === arg);
      if (!s) throw new Error(`no conversation "${arg}" (log list shows them)`);
      out(`${day(s.started_at)} ${time(s.started_at)}-${time(s.last_at)} (about ${minutes(s.started_at, s.last_at)} min) ${s.id}`);
      for (const t of d.log.turns(s.id)) out(turnLine(t, d.names));
    },
  });

  /** Vectors for what lacks them, then organizing everything not organized yet (one by one, as the old tool did). */
  const vectorsAndOrganize = async (out: (l: string) => void, signal: AbortSignal) => {
    const store = d.store!;
    if (!d.embed || !d.llm || !d.words) return void out('no embeddings or no model for memory, so nothing is organized');
    const id = await d.modelId();
    if (!id) return void out('the embedding model is not ready');
    const v = await syncVectors(store, d.embed, id, { signal });
    out(`vectors to search memory by: made ${v.added} (${v.modelId}${v.activated ? '; searched with it from now on' : ''})`);
    const pending = store.unorganizedEvents().length;
    if (pending) out(`${pending} events not organized yet; the model is asked one by one, which takes a while`);
    out(organized(await organizeMemories(d.words, d.llm, store, d.embed, id, { signal })));
  };

  ctx.commands.register({
    name: 'memory',
    usage: 'memory show [-n <events>] | extract [--dry] | organize | backup [<name>] | backups | restore <point> | export [<file>] | import <file>',
    summary: 'look at memory, or extract and organize now',
    description:
      'show: facts, guesses, what she said about herself, the merged memories, stories going on and recent events. extract: every conversation not extracted yet, now (--dry: only show what would be remembered), then vectors and organizing. organize: vectors and organizing only. backup: a backup point of the log and memory now (a name keeps it until removed by hand). backups: the points, newest first. restore: go back to a point (its number in backups, its id or its name) at the next start (restart); the state just before is kept as a point. export: the log and memory into one JSON file (every row, the vectors with their model; it holds the conversations as they were, so keep it private). import: replace the log and memory with an export at the next start (restart); the state just before is kept as a point.',
    permission: 'memory',
    options: [
      { name: 'events', short: 'n', value: true, summary: 'how many recent events show lists (default 20)' },
      { name: 'dry', summary: 'extract without saving' },
    ],
    run: async ({ args, opts, out, signal }) => {
      const store = d.store;
      if (!store) throw new Error('memory is not open');
      const sub = args[0] ?? 'show';
      if (sub === 'show') {
        const n = opts.events === undefined ? 20 : Number(opts.events);
        if (!Number.isInteger(n) || n < 0) throw new Error(`-n wants a whole number, got "${String(opts.events)}"`);
        const facts = store.facts();
        out(`facts (${facts.length})`);
        for (const f of facts) out(`  ${f.key}: ${f.short}${f.basis === 'repeated' ? ' (a guess confirmed again and again)' : ''}${f.previous ? ` (was "${f.previous.short}")` : ''}`);
        const cands = store.candidates();
        if (cands.length) {
          out(`guesses (${cands.length}; a fact once they come up again on another day)`);
          for (const c of cands) out(`  ${c.key}: ${c.short}`);
        }
        const self = store.facts('character');
        out(`about her (${self.length})`);
        for (const f of self) out(`  ${f.key}: ${f.short}${f.previous ? ` (was "${f.previous.short}")` : ''}`);
        const selfCands = store.candidates('character');
        if (selfCands.length) {
          out(`about her, candidates (${selfCands.length}; confirmed once she says it again on another day)`);
          for (const c of selfCands) out(`  ${c.key}: ${c.short}`);
        }
        const models = store.embeddingModels();
        const active = models.find((m) => m.status === 'active');
        const building = models.some((m) => m.status === 'building') ? ' (being made again with another model)' : '';
        out(`vectors to search by: ${active ? `${active.id} (${store.vectors().size}/${store.eventCount()})` : 'none yet'}${building}`);
        const mems = store.memories();
        out(`merged memories (${mems.length} kinds; ${store.unorganizedEvents().length} events not organized yet)`);
        for (const m of mems) {
          out(`  [${m.kind}] ${m.topic} (${m.eventIds.length} events)`);
          out(`    ${m.text}`);
        }
        const open = store.events({ openOnly: true });
        out(`stories going on (${open.length})`);
        for (const e of open) out(`  ${when(e.occurred_at)} ${e.topic}: ${e.open_note ?? ''}`);
        const events = store.events({ limit: n });
        out(`recent events (${events.length})`);
        for (const e of events) {
          const told = e.origin === 'told' ? ` (told${{ exact: '', day: ', that day', week: ', about a week before', month: ', time unclear' }[e.occurred_precision]})` : '';
          const res = { success: 'success', failure: 'failure', neutral: '' }[e.outcome ?? 'neutral'];
          out(`  ${when(e.occurred_at)} [${e.topic}]${told}${res ? ` result: ${res}` : ''}${e.open ? ' (going on)' : ''}`);
          out(`    ${e.summary}`);
          if (e.details.length) out(`    details: ${e.details.join(', ')}`);
          for (const q of e.quotes) out(`    ${q.speaker === 'user' ? 'owner' : 'her'}: "${q.text}"${q.replyTo ? ` (to "${q.replyTo}")` : ''}`);
        }
        return;
      }
      if (sub === 'extract') {
        if (!d.log || !d.llm || !d.words) throw new Error('needs the conversation log, a model for memory and the memory texts');
        if (d.lock.busy) throw new Error('memory is being extracted in the background now; try again in a moment');
        const dry = opts.dry === true;
        d.lock.busy = true;
        try {
          if (dry) out('(only trying: nothing is saved)');
          const reports = await extractPending(d.words, d.llm, d.log, store, {
            extractChars: d.extractChars,
            sessionGapMs: d.sessionGapMs,
            force: true,
            dryRun: dry,
            signal,
            names: d.names,
            character: d.character,
            onSession: (id, i, n) => out(`[${i}/${n}] extracting conversation ${id} (10 to 30 s each)`),
          });
          if (!reports.length) out('every conversation is extracted already');
          for (const r of reports) for (const l of reportLines(r)) out(l);
          if (!dry) ctx.log.info(`extracted by hand: ${reports.length} conversations, ${reports.reduce((n, r) => n + r.events.length, 0)} events`);
        } finally {
          d.lock.busy = false;
        }
        if (!dry) await vectorsAndOrganize(out, signal);
        return;
      }
      if (sub === 'organize') {
        await vectorsAndOrganize(out, signal);
        return;
      }
      if (sub === 'backup') {
        const p = d.backups.create(d.current(), { name: args[1] });
        out(`made the backup point ${p.id} (${mb(p.bytes)})`);
        return;
      }
      if (sub === 'backups') {
        const all = d.backups.list();
        if (!all.length) return void out('no backup points yet');
        all.forEach((p, i) => out(`${String(i + 1).padStart(3)}. ${p.id}  ${mb(p.bytes)}  ${p.name ? `"${p.name}"` : `auto (${p.auto})`}`));
        return;
      }
      if (sub === 'restore') {
        const ref = args[1];
        if (!ref) throw new Error('wants a point (its number in memory backups, its id or its name)');
        const p = d.backups.find(ref);
        if (!p) throw new Error(`no backup point "${ref}" (memory backups lists them)`);
        d.backups.requestRestore(p);
        out(`goes back to ${p.id} at the next start: type restart (the state just before is kept as a point first)`);
        return;
      }
      if (sub === 'export') {
        const p2 = (n: number) => String(n).padStart(2, '0');
        const t = new Date(d.now());
        const name = `memory-${t.getFullYear()}${p2(t.getMonth() + 1)}${p2(t.getDate())}-${p2(t.getHours())}${p2(t.getMinutes())}${p2(t.getSeconds())}.json`;
        const file = args[1] ? resolve(args[1]) : join(d.exportDir, name);
        const x = makeExport(d.current().log, d.current().store, d.now());
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify(x, null, 1));
        out(`exported ${exportCounts(x)} to ${file} (${mb(statSync(file).size)}; it holds the conversations as they were: keep it private)`);
        return;
      }
      if (sub === 'import') {
        if (!args[1]) throw new Error('wants an export file');
        const file = resolve(args[1]);
        const x = readExport(file);
        d.backups.requestImport(file);
        out(`imports ${exportCounts(x)} at the next start: type restart (the log and memory now are kept as a point first, then replaced)`);
        return;
      }
      throw new Error(`wants show, extract, organize, backup, backups, restore, export or import, got "${sub}"`);
    },
  });
}
