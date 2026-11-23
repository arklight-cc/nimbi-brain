/**
 * Recalling before a reply, and before speaking first: the mid-term (this call's earlier part, as events) and the
 * long-term memory that fits what was said. Given to the talk through its context sources.
 */
import type { EmbedService, ModuleContext, NimbiModule } from '@arklight/nimbi-kernel';
import { speakers } from '../dialogue/dialogue.ts';
import { DEFAULT_RECALL, earlierBlock, memoryBlock, memoryItems, newerInCall, searchMemories } from './recall.ts';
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
    const { lang, settings } = ctx.services.get('persona');
    const embed: EmbedService | null = ctx.services.has('embed') ? ctx.services.get('embed') : null;
    const w = memory.words;
    const store = memory.store;
    if (!w || !store) return;
    const log = (m: string) => ctx.log.info(m);
    const now = this.now;
    const strip = speakers(lang).strip;

    /** Long-term memory for a text: the block, and what was found (for the log). */
    const searchLong = async (text: string, mid: EventRow[]): Promise<{ memory: string; found: string }> => {
      if (!embed) return { memory: '', found: 'no embeddings' };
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
      if (!got) return { memory: '', found: `no embedding within ${RECALL_WAIT_MS} ms, so no long-term memory` };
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
      const block = memoryBlock(w, r, { diary: store.diary().length > 0, newer, owner: settings.userName });
      let found = { none: 'none', ambiguous: `unclear (${r.top.map((t) => t.item.memory.kind).join(', ')})`, confident: `"${r.top[0]?.item.memory.kind}"` }[r.verdict];
      if (newer.length) found += ` and ${newer.length} newer from this call`;
      return { memory: block, found };
    };

    talk.addContext(async (said) => {
      if (!memory.settings.recall) return undefined;
      const text = strip(said); // speaker marks are not searched
      const t0 = performance.now();
      const mid = memory.midTerm();
      const { memory: block, found } = await searchLong(text, mid);
      log(`  recalled: long-term ${found}, mid-term ${mid.length} events (${Math.round(performance.now() - t0)} ms)`);
      return { earlier: earlierBlock(w, mid) || undefined, memory: block || undefined, memoryAt: 'system' };
    });

    // speaking first: the mid-term, and long-term memory searched with the last four lines
    // (2026-11-20, the owner: what she brought up was ordinary and used no long-term memory)
    talk.addProactiveContext(async () => {
      const mid = memory.midTerm();
      const recent = talk.lines
        .slice(-4)
        .map((l) => strip(l.text))
        .join('\n')
        .trim();
      let block = '';
      if (memory.settings.recall && recent) {
        const t0 = performance.now();
        const r = await searchLong(recent, mid);
        block = r.memory;
        log(`  recalled before speaking first, by the last lines: long-term ${r.found} (${Math.round(performance.now() - t0)} ms)`);
      }
      return { earlier: earlierBlock(w, mid) || undefined, memory: block || undefined, memoryAt: 'system' };
    });
  }

  async stop(): Promise<void> {}
}
