/**
 * Recalling before a reply, and before speaking first: the mid-term (this call's earlier part, as events), the
 * long-term memory and her own opinions that fit what was said, the diary, and who she is talking to (closeness).
 * Given to the talk through its context sources.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EmbedService, ModuleContext, NimbiModule } from '@arklight/nimbi-kernel';
import { describeAgo, speakers } from '../dialogue/dialogue.ts';
import { fill } from '../text.ts';
import { DEFAULT_RECALL, earlierBlock, memoryBlock, memoryItems, newerInCall, searchMemories } from './recall.ts';
import { pickSelf, selfBlock, selfItems, selfText } from './self.ts';
import type { EventRow } from './store.ts';

/** When embedding the question takes longer than this, the reply goes without long-term memory (never later). */
export const RECALL_WAIT_MS = 400;

export class RecallModule implements NimbiModule {
  readonly id = 'brain.recall';
  readonly provides = [];
  readonly needs = ['persona', 'memory', 'talk'];
  readonly wants = ['embed'];
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const memory = ctx.services.get('memory');
    const talk = ctx.services.get('talk');
    const { lang, settings, persona } = ctx.services.get('persona');
    const d = persona.dialogue;
    const embed: EmbedService | null = ctx.services.has('embed') ? ctx.services.get('embed') : null;
    const w = memory.words;
    const store = memory.store;
    if (!w || !store) return;
    const log = (m: string) => ctx.log.info(m);
    const now = this.now;
    const strip = speakers(lang).strip;

    // her opinions' vectors (made once per text; 2026-11-22)
    const selfVecs = new Map<string, Float32Array>();
    /** Her earlier opinions that fit. exclude: headings already brought up when speaking first in this run. */
    const searchSelf = async (qv: Float32Array, text: string, exclude?: Set<string>): Promise<{ block: string; keys: string[] }> => {
      const items = selfItems(store);
      if (!items.length || !embed) return { block: '', keys: [] };
      const missing = items.map(selfText).filter((t) => !selfVecs.has(t));
      if (missing.length) (await embed.embed(missing, 'doc')).forEach((v, i) => selfVecs.set(missing[i]!, v));
      const picked = pickSelf(
        w,
        items,
        items.map((s) => selfVecs.get(selfText(s))),
        qv,
        text,
        { exclude },
      );
      return { block: selfBlock(w, picked), keys: picked.map((s) => s.key) };
    };

    /** Long-term memory and her opinions for a text: the block, what was found (for the log), and the opinions used. */
    /** Who is listening, from the line (a name mark, else the owner). */
    const listenerOf = (said: string): string => {
      const name = speakers(lang).of(said.split('\n').at(-1) ?? '');
      if (!name) return memory.settings.ownerId;
      return Object.entries(memory.names()).find(([, n]) => n === name)?.[0] ?? name;
    };
    const nameOf = (id: string) => (id === memory.settings.ownerId ? settings.userName || w.m.user : (memory.names()[id] ?? id));
    // stopped before someone's secret ("Filtered."): told to that person the next time she talks with them (2026-11-25, the owner)
    type Slip = { of: string; to: string; topic: string; at: number };
    const slipPath = join(ctx.dataDir, 'slips.json');
    let slips: Slip[] = [];
    try {
      if (existsSync(slipPath)) slips = JSON.parse(readFileSync(slipPath, 'utf8')) as Slip[];
    } catch {
      slips = [];
    }
    const saveSlips = () => {
      try {
        writeFileSync(slipPath, JSON.stringify(slips));
      } catch (e) {
        ctx.log.warn(`could not save slips: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    /** The words to stop before, and what to do when she is stopped. */
    const slipGuard = (owners: Map<string, { of: string; topic: string }>, listener: string) => ({
      secrets: [...owners.keys()],
      onSlip: (word: string) => {
        const o = owners.get(word);
        if (!o) return;
        slips.push({ of: o.of, to: listener, topic: o.topic, at: now() });
        saveSlips();
        log(`  stopped before ${nameOf(o.of)}'s secret "${o.topic}" (filtered), to tell them`);
      },
    });
    /** For the person whose secret was stopped: a note to tell them (once). */
    const slipNote = (listener: string): string | undefined => {
      if (!d.slipTell) return undefined;
      const mine = slips.filter((s) => s.of === listener);
      if (!mine.length) return undefined;
      slips = slips.filter((s) => s.of !== listener);
      saveSlips();
      log(`  telling ${nameOf(listener)} about ${mine.length} filtered secret(s)`);
      return mine.map((s) => fill(d.slipTell, { to: nameOf(s.to), topic: s.topic })).join('');
    };
    const searchLong = async (text: string, mid: EventRow[], selfExclude?: Set<string>, listener = memory.settings.ownerId): Promise<{ memory: string; found: string; selfKeys: string[]; secrets?: string[]; onSlip?: (word: string) => void }> => {
      if (!embed) return { memory: '', found: 'no embeddings', selfKeys: [] };
      const timeout = new Promise<null>((r) => {
        const t = setTimeout(() => r(null), RECALL_WAIT_MS);
        t.unref?.();
      });
      const got = await Promise.race([
        (async () => {
          const id = await memory.modelId();
          if (!id) return null;
          const [qv] = await embed.embed([text], 'query');
          return qv ? { id, qv } : null;
        })().catch(() => null),
        timeout,
      ]);
      if (!got) return { memory: '', found: `no embedding within ${RECALL_WAIT_MS} ms, so no long-term memory`, selfKeys: [] };
      const r = searchMemories(w, memoryItems(store, got.id), got.qv, text, now(), DEFAULT_RECALL);
      // the memory's sequel in this call's mid-term goes before it, as the newer one (a plan that changed)
      const newer = newerInCall(
        r,
        mid,
        got.qv,
        store.vectorsOf(
          mid.map((e) => e.id),
          got.id,
        ),
        DEFAULT_RECALL.absMin,
      );
      let block = memoryBlock(w, r, { diary: store.diary().length > 0, newer, owner: settings.userName, otherNames: Object.values(settings.speakerNames) });
      let found = { none: 'none', ambiguous: `unclear (${r.top.map((t) => t.item.memory.kind).join(', ')})`, confident: `"${r.top[0]?.item.memory.kind}"` }[r.verdict];
      if (newer.length) found += ` and ${newer.length} newer from this call`;
      // something in it someone asked to keep secret from this listener: she knows, says so to herself, and stops if it slips
      let guard: ReturnType<typeof slipGuard> | undefined;
      if (r.verdict === 'confident' && w.m.recall.secret) {
        const evs = store.eventsByIds(r.top[0]!.item.memory.eventIds).filter((e) => e.secret_of && e.secret_of !== listener);
        if (evs.length) {
          block += `\n${fill(w.m.recall.secret, { name: [...new Set(evs.map((e) => nameOf(e.secret_of!)))].join(w.l.listSep), topics: [...new Set(evs.map((e) => e.topic))].join(w.l.listSep) })}`;
          const owners = new Map<string, { of: string; topic: string }>();
          for (const e of evs) for (const k of [e.topic, ...e.details]) if ([...k].length >= 2 && !owners.has(k)) owners.set(k, { of: e.secret_of!, topic: e.topic });
          guard = slipGuard(owners, listener);
          found += `, secrets of ${[...new Set(evs.map((e) => nameOf(e.secret_of!)))].join(', ')}`;
        }
      }
      let selfKeys: string[] = [];
      try {
        const own = await searchSelf(got.qv, text, selfExclude);
        if (own.block) {
          block = [block, own.block].filter(Boolean).join('\n\n');
          found += `, her opinions "${own.keys.join('", "')}"`;
          selfKeys = own.keys;
        }
      } catch (e) {
        found += `, her opinions not searched (${e instanceof Error ? e.message : String(e)})`;
      }
      return { memory: block, found, selfKeys, ...guard };
    };

    talk.addContext(async (said) => {
      const listener = listenerOf(said);
      const told = slipNote(listener);
      if (!memory.settings.recall) return told ? { note: told } : undefined;
      const text = strip(said); // speaker marks are not searched
      const t0 = performance.now();
      const mid = memory.midTerm();
      const { memory: block, found, secrets, onSlip } = await searchLong(text, mid, undefined, listener);
      log(`  recalled: long-term ${found}, mid-term ${mid.length} events (${Math.round(performance.now() - t0)} ms)`);
      // the diary: the last week, and days the question names
      return { earlier: earlierBlock(w, mid) || undefined, memory: block || undefined, memoryAt: 'system', diary: memory.diaryFor(text) || undefined, relation: memory.closenessFor(said), note: told, secrets, onSlip };
    });

    // her opinions already brought up when speaking first in this run (the same one again and again is boring)
    const usedSelf = new Set<string>();
    // speaking first: the mid-term, the diary, and long-term memory searched with the last four lines
    // (2026-11-20, the owner: what she brought up was ordinary and used no long-term memory)
    talk.addProactiveContext(async (kind) => {
      const mid = memory.midTerm();
      const greeting = kind === 'greet' || kind === 'arrive';
      // a greeting has no lines to search by (the call's are cleared): search by who they are in her eyes (2026-11-25)
      const profile = greeting ? (store.relationship(memory.settings.ownerId)?.profile ?? '') : '';
      const recent = greeting
        ? profile
        : talk.lines
            .slice(-4)
            .map((l) => strip(l.text))
            .join('\n')
            .trim();
      // greeting: with the owner; otherwise with whoever spoke last
      const lastSaid = greeting ? '' : (talk.lines.filter((l) => l.role === 'user').at(-1)?.text ?? '');
      const listener = listenerOf(lastSaid);
      let block = '';
      let guard: { secrets?: string[]; onSlip?: (word: string) => void } = {};
      if (memory.settings.recall && recent) {
        const t0 = performance.now();
        const r = await searchLong(recent, mid, usedSelf, listener);
        for (const k of r.selfKeys) usedSelf.add(k);
        block = r.memory;
        guard = { secrets: r.secrets, onSlip: r.onSlip };
        log(`  recalled before speaking first, by ${greeting ? 'who they are' : 'the last lines'}: long-term ${r.found} (${Math.round(performance.now() - t0)} ms)`);
      }
      // greeting: when they last talked (2026-11-25: "at last!" every time, a few minutes after the last call)
      let note: string | undefined;
      if (greeting) {
        const now = Date.now();
        const last = memory.log?.lastSpokeBefore(memory.settings.ownerId, now, true) ?? null;
        const ago = last === null ? '' : describeAgo(now - last, lang);
        note = (last === null ? d.firstTalk : ago && d.lastTalk ? fill(d.lastTalk, { ago }) : '') || undefined;
      }
      // a secret of theirs she was stopped before: she tells them with the greeting (speaking first may come to nothing)
      const told = greeting ? slipNote(listener) : undefined;
      if (told) note = `${note ?? ''}${told}`;
      // a greeting always comes with topic candidates (things going on, recent events, with others too), to bring one up
      const topics = greeting ? memory.topics() || undefined : undefined;
      return { earlier: earlierBlock(w, mid) || undefined, memory: block || undefined, memoryAt: 'system', diary: memory.diaryFor('') || undefined, relation: memory.closenessFor(lastSaid), note, topics, ...guard };
    });
  }

  async stop(): Promise<void> {}
}
