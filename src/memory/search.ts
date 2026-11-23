/**
 * Searching memory. Closeness of meaning, plus hints from dates, activity names and matching words, ranks the
 * memories; then one is chosen, or it is unclear between two, or none fits. Only one memory's text is given;
 * when unclear, only headings.
 *
 * 2026-11-16 (measured on six months of made-up conversations): for short questions the right memory's closeness
 * (0.44-0.47) and that of unrelated ones (0.43-0.46) overlap. So a word of the question found in a memory, and not
 * common to many memories, makes it a candidate even below the closeness threshold.
 */
import type { Lang } from '../lang.ts';

export type SearchItem = {
  /** Vectors to search by; the closest counts. */
  vecs: Float32Array[];
  /** Text where words are matched (headings, summaries, details). */
  text: string;
  /** Activity names. */
  activities: string[];
  /** When it happened (merged ones: first and last). */
  firstAt: number;
  latestAt: number;
  /** Words from the details; one found in the question counts as a match (question words are only runs of one script). */
  keywords?: string[];
};

export type SearchWeights = { time: number; activity: number; lex: number; unique: number };
/**
 * The weights for dates, activity names and words. unique: a word of 4 or more characters matching only one memory
 * (2026-11-19: "when we talked about Night on the Galactic Railroad" hit "morning or night?" instead of the memory
 * with that title in its details; an ordinary match of +0.04 could not beat the difference in closeness).
 */
export const DEFAULT_WEIGHTS: SearchWeights = { time: 0.08, activity: 0.05, lex: 0.04, unique: 0.12 };
/** Words at least this long count for "matches only one" (short words often appear once by chance). */
const UNIQUE_MIN = 4;

/** act: an activity name is in the question. */
export type Scored<T> = { item: T; cos: number; score: number; lex: string[]; act?: boolean };
export type SearchVerdict<T> = { verdict: 'none' | 'ambiguous' | 'confident'; top: Scored<T>[] };

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / Math.sqrt(na * nb || 1);
}

type SearchWords = NonNullable<Lang['memory']>;

/** The words of a question matched against memories (runs from the language pack, less the framing words). */
export function queryTerms(l: SearchWords, q: string): string[] {
  const stop = new Set(l.stopTerms);
  const runs = q.match(new RegExp(l.terms, 'gu')) ?? [];
  return [...new Set(runs.filter((t) => !stop.has(t)))];
}

const DAY = 86_400_000;
const startOfDay = (t: number) => {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/** The period a question asks about (two days ago, yesterday, last week, recently, a month), or undefined. */
export function timeRange(l: SearchWords, q: string, now: number): [number, number] | undefined {
  const p = l.periods;
  const has = (re: string | undefined) => !!re && new RegExp(re, 'u').test(q);
  const today = startOfDay(now);
  if (has(p.twoDaysAgo)) return [today - 2 * DAY, today - DAY];
  if (has(p.yesterday)) return [today - DAY, today];
  if (has(p.today)) return [today, now];
  if (has(p.lastWeek)) return [today - 14 * DAY, today - 5 * DAY];
  if (has(p.thisWeek)) return [today - 7 * DAY, now];
  if (has(p.recent)) return [today - 14 * DAY, now];
  const d = new Date(now);
  if (has(p.lastMonth)) return [new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), new Date(d.getFullYear(), d.getMonth(), 1).getTime()];
  if (has(p.thisMonth)) return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), now];
  const m = p.month ? q.match(new RegExp(p.month, 'u')) : null;
  if (m) {
    const month = Number(m[1]) - 1;
    const year = month > d.getMonth() ? d.getFullYear() - 1 : d.getFullYear();
    return [new Date(year, month, 1).getTime(), new Date(year, month + 1, 1).getTime()];
  }
  return undefined;
}

/**
 * Ranks: closeness + date (in the period +1, outside -1) + activity name + words. Words in more than 3 in 10
 * memories (common words) do not count.
 */
export function rank<T extends SearchItem>(l: SearchWords, qv: Float32Array, q0: string, items0: T[], now: number, w: SearchWeights = DEFAULT_WEIGHTS): Scored<T>[] {
  // words match regardless of case and width (2026-11-22: "aiじゃん" did not match "AI")
  const q = fold(q0);
  const items = items0.map((it) => ({ it, text: fold(it.text), keywords: it.keywords?.map(fold), activities: it.activities.map(fold) }));
  const terms = queryTerms(l, q);
  const range = timeRange(l, q, now);
  const common = new Set(terms.filter((t) => items.filter((it) => it.text.includes(t)).length > Math.max(1, items.length * 0.3)));
  const kwCommon = (k: string) => items.filter((it) => it.keywords?.includes(k)).length > Math.max(1, items.length * 0.3);
  return items
    .map((item) => {
      const cos = Math.max(...item.it.vecs.map((v) => cosine(qv, v)));
      const lex = terms.filter((t) => !common.has(t) && item.text.includes(t));
      for (const k of item.keywords ?? []) if ([...k].length >= 2 && q.includes(k) && !lex.includes(k) && !kwCommon(k)) lex.push(k);
      const act = item.activities.some((a) => a && (q.includes(a) || terms.some((t) => a.includes(t)))) ? 1 : 0;
      const time = range ? (item.it.latestAt >= range[0] && item.it.firstAt < range[1] ? 1 : -1) : 0;
      const unique = lex.some((t) => [...t].length >= UNIQUE_MIN && items.filter((it) => it.text.includes(t) || it.keywords?.includes(t)).length === 1);
      const score = cos + w.time * time + w.activity * act + w.lex * (lex.length ? 1 : 0) + w.unique * (unique ? 1 : 0);
      return { item: item.it, cos, score, lex, act: act > 0 };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * One memory, unclear between two, or none. A candidate has a matching uncommon word or activity name, or
 * closeness of at least absMin; with neither word nor activity (closeness only), at least vecMin (2026-11-22:
 * short call lines like "I should get changed" hit an unrelated "interview practice" at 0.495-0.551 without a word in
 * common). Unclear when the top two are closer than margin (and the second is a candidate too).
 */
export function decide<T>(scored: Scored<T>[], o: { absMin: number; margin: number; vecMin?: number }): SearchVerdict<T> {
  const vecMin = Math.max(o.absMin, o.vecMin ?? o.absMin);
  const ok = (s: Scored<T>) => s.lex.length > 0 || s.act || s.cos >= vecMin;
  const cands = scored.filter(ok);
  if (!cands.length) return { verdict: 'none', top: scored.slice(0, 2) };
  if (cands.length > 1 && cands[0]!.score - cands[1]!.score < o.margin) return { verdict: 'ambiguous', top: cands.slice(0, 2) };
  return { verdict: 'confident', top: cands.slice(0, 1) };
}

/** Evens out words before comparing (width, case). */
export function fold(t: string): string {
  return t.normalize('NFKC').toLowerCase();
}
