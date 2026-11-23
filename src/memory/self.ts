/**
 * What she said before about herself (opinions, likes, dreams), given when it fits the talk (2026-11-22, decided
 * with the owner). A list of topics in her character makes her circle inside that list; collecting what she says
 * and recalling it when it fits gives her more to say the more she talks. The content is hers; code only picks.
 * Picking (measured on 12 opinions, 13 lines that fit and 10 that do not): closeness alone cannot tell them apart
 * (fitting 0.45-0.62, not fitting up to 0.62). A word of the heading in what was said, or closeness of 0.55 or
 * more, closest first, two at most: 12 of 13 fitting, 1 of 10 not.
 */
import { fill } from '../text.ts';
import type { MemoryWords } from './extract.ts';
import { cosine } from './search.ts';
import type { MemoryStore } from './store.ts';

export type SelfItem = { key: string; short: string; at: number };

/** Both the confirmed ones and the candidates (all said by her). A confirmed one wins over a candidate on the same key. */
export function selfItems(store: MemoryStore): SelfItem[] {
  const out = new Map<string, SelfItem>();
  for (const c of store.candidates('character')) out.set(c.key, { key: c.key, short: c.short, at: c.last_seen_at });
  for (const f of store.facts('character')) out.set(f.key, { key: f.key, short: f.short, at: f.stated_at });
  return [...out.values()];
}

/** The text that is embedded (heading and content). */
export function selfText(s: SelfItem): string {
  return `${s.key}: ${s.short}`;
}

export const SELF_MIN = 0.55;

/** Those that fit what was said, closest first, limit at most. vecs: in the order of items. exclude: headings. */
export function pickSelf(
  w: Pick<MemoryWords, 'l'>,
  items: SelfItem[],
  vecs: (Float32Array | undefined)[],
  qv: Float32Array,
  q: string,
  o: { min?: number; limit?: number; exclude?: Set<string> } = {},
): SelfItem[] {
  const min = o.min ?? SELF_MIN;
  const split = new RegExp(w.l.keySplit, 'u');
  const scored = items.flatMap((s, i) => {
    if (o.exclude?.has(s.key)) return [];
    const v = vecs[i];
    const c = v ? cosine(qv, v) : 0;
    const named = s.key.split(split).some((x) => x.length > 0 && q.includes(x));
    return named || c >= min ? [{ s, c: c + (named ? 1 : 0) }] : [];
  });
  return scored
    .sort((a, b) => b.c - a.c)
    .slice(0, o.limit ?? 2)
    .map((x) => x.s);
}

/** The block given with a reply. */
export function selfBlock(w: MemoryWords, items: SelfItem[]): string {
  if (!items.length) return '';
  const t = w.m.self;
  return [t.title, ...items.map((s) => fill(t.item, { key: s.key, short: s.short })), t.rule].join('\n');
}
