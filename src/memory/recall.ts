/**
 * Recalling: what memory goes with a reply.
 *   Long-term: the merged texts per kind, searched; one found gives its text, unclear gives headings only.
 *   Mid-term: in this call, the events taken from lines that fell out of the conversation, in their place.
 * One story is given in one place only. The mid-term has a limit: what overflows is merged into long-term memory
 * first and only then leaves the mid-term, so an event is never in both.
 */
import { fill } from '../text.ts';
import type { MemoryWords } from './extract.ts';
import { cosine, decide, rank, type SearchItem, type SearchVerdict } from './search.ts';
import type { EventRow, MemoryRow, MemoryStore } from './store.ts';

export type RecallOptions = {
  /** Below this closeness nothing fits; closer than margin, it is unclear between two. */
  absMin: number;
  margin: number;
  /**
   * With neither a matching word nor activity (closeness only), at least this (2026-11-22: short call lines hit
   * unrelated memories at 0.495-0.551). On about two years of memories: unrelated short lines found nothing in 20 of
   * 20 (was 15), the question set stayed 22/22, rewordings without a shared word went from 5/8 to 4/8.
   */
  vecMin: number;
};

export const DEFAULT_RECALL: RecallOptions = { absMin: 0.486, margin: 0.05, vecMin: 0.56 };

/** What is searched: the merged texts per kind. */
export type MemoryItem = SearchItem & { memory: MemoryRow };

/** The merged texts, ready to search. Words also match the events' headings, summaries and details (merging can drop details). */
export function memoryItems(store: MemoryStore, modelId?: string): MemoryItem[] {
  const vecs = store.memoryVectors(modelId);
  return store.memories().flatMap((m) => {
    const v = vecs.get(m.kindId);
    if (!v) return [];
    const es = store.eventsByIds(m.eventIds);
    if (!es.length) return [];
    return [
      {
        memory: m,
        vecs: [v],
        text: `${m.topic} ${m.text} ${es.map((e) => `${e.topic} ${e.summary} ${e.details.join(' ')}`).join(' ')}`,
        activities: [...new Set(es.map((e) => e.activity))],
        firstAt: Math.min(...es.map((e) => e.occurred_at)),
        latestAt: Math.max(...es.map((e) => e.occurred_at)),
        keywords: [...new Set(es.flatMap((e) => e.details))],
      },
    ];
  });
}

export function searchMemories(w: Pick<MemoryWords, 'l'>, items: MemoryItem[], qv: Float32Array, q: string, now: number, o: RecallOptions): SearchVerdict<MemoryItem> {
  return decide(rank(w.l, qv, q, items, now), o);
}

/**
 * When one memory was found: events of this call's mid-term that look like its sequel (newer than it, close to
 * both the question and the memory). At most two. 2026-11-19: a trip's dates changed in this call, long-term memory
 * had only the old dates, and she answered with those (0/10). Mid-term events have no kind yet, so closeness decides.
 */
export function newerInCall(r: SearchVerdict<MemoryItem>, mid: EventRow[], qv: Float32Array, vecs: Map<string, Float32Array>, absMin: number): EventRow[] {
  if (r.verdict !== 'confident') return [];
  const item = r.top[0]!.item;
  const near = (v: Float32Array) => cosine(qv, v) >= absMin && Math.max(...item.vecs.map((m) => cosine(m, v))) >= absMin;
  return mid.filter((e) => e.occurred_at > item.latestAt && vecs.has(e.id) && near(vecs.get(e.id)!)).slice(-2);
}

/**
 * The long-term memory block: one memory's text, or headings when unclear, or that nothing was found.
 * newer: its sequel in this call (newerInCall), given as the newer one. diary: a diary goes with it too (so the
 * rules for none and unclear do not stop answering from it). owner, otherNames: the owner's name and other people's.
 * ago: how long ago the memory's newest part was (describeAgo).
 */
export function memoryBlock(w: MemoryWords, r: SearchVerdict<MemoryItem>, extra: { diary?: boolean; newer?: EventRow[]; owner?: string; otherNames?: string[]; ago?: string } = {}): string {
  const c = w.m.recall;
  if (r.verdict === 'confident') {
    const newer = extra.newer ?? [];
    const text = [r.top[0]!.item.memory.text, ...newer.map((e) => e.summary)].join('\n');
    const named = (extra.otherNames ?? []).filter((n) => text.includes(n));
    // a sequel in this call goes first (how things are now), the older memory after it
    const memo = newer.length ? fill(c.foundNewer, { newer: newer.map((e) => `  ${eventLine(w, e)}`).join('\n'), older: r.top[0]!.item.memory.text }) : `${c.found}\n${r.top[0]!.item.memory.text}`;
    return [
      memo,
      ...(extra.ago && c.foundAgo && !newer.length ? [fill(c.foundAgo, { ago: extra.ago })] : []),
      c.onlyRecord,
      c.dates,
      c.heard,
      ...(named.length ? [fill(c.others, { owner: extra.owner || c.ownerUnknown, name: named[0]! })] : []),
      c.noDodge,
      ...(r.top[0]!.item.memory.text.includes(c.feelingMark) || newer.some((e) => e.feeling) ? [c.feeling] : []),
    ].join('\n');
  }
  // what the diary says answers questions by date ("what did we talk about yesterday?") even when no memory was found
  const byDiary = extra.diary ? [c.byDiary] : [];
  if (r.verdict === 'ambiguous') {
    return [fill(c.ambiguous, { topics: r.top.map((t) => `- ${t.item.memory.topic}`).join('\n') }), ...byDiary, extra.diary ? c.ambiguousDiary : c.ambiguousNoDiary].join('\n');
  }
  return [c.none, ...byDiary, extra.diary ? c.noneDiary : c.noneNoDiary].join('\n');
}

const p2 = (n: number) => String(n).padStart(2, '0');

/** The mid-term block: events of this call from lines that fell out of the conversation (in order), where those lines were. */
export function earlierBlock(w: MemoryWords, events: EventRow[]): string {
  if (!events.length) return '';
  const c = w.m.recall;
  return [c.earlier, ...events.map((e) => eventLine(w, e)), ...(events.some((e) => e.feeling) ? [c.earlierFeeling] : [])].join('\n');
}

/** One mid-term line. */
export function eventLine(w: MemoryWords, e: EventRow): string {
  const c = w.m.recall;
  const d = new Date(e.occurred_at);
  return fill(c.line, {
    hour: d.getHours(),
    minute: p2(d.getMinutes()),
    summary: e.summary,
    details: e.details.length ? fill(c.lineDetails, { details: e.details.join(w.l.listSep) }) : '',
    feeling: e.feeling ? fill(c.lineFeeling, { feeling: e.feeling }) : '',
  });
}

const chars = (s: string) => [...s].length;

/**
 * The mid-term's events (decided 2026-11-18): this call's events whose lines have at least partly fallen out of the
 * conversation (waiting for all of them would leave a gap), not yet merged into long-term memory. In order.
 * oldestId: the oldest line still in the conversation (Infinity when it is empty).
 */
export function midTermEvents(store: MemoryStore, sessionId: string, oldestId: number): EventRow[] {
  return store
    .unorganizedEvents()
    .filter((e) => e.session_id === sessionId && (e.source_turn_from ?? e.source_turn_to ?? Number.POSITIVE_INFINITY) < oldestId)
    .sort((a, b) => (a.source_turn_from ?? 0) - (b.source_turn_from ?? 0));
}

/** Over midChars: the oldest events to take out until keepChars are left (they go into long-term memory). */
export function midTermOverflow(w: MemoryWords, events: EventRow[], midChars: number, keepChars: number): EventRow[] {
  let rest = chars(events.map((e) => eventLine(w, e)).join('\n'));
  if (rest <= midChars) return [];
  const out: EventRow[] = [];
  for (const e of events) {
    if (rest <= keepChars) break;
    out.push(e);
    rest -= chars(eventLine(w, e)) + 1;
  }
  return out;
}

/**
 * Topic candidates (2026-11-19, speaking first): given when she speaks first, and when the owner's answers are thin.
 * - Stories still going on (plans, promises, things being tried), in a new order each time
 * - One topic not talked about for a while (a kind whose last event is older than quietDays)
 * exclude: ids already offered in this run (so the same thing is not asked again and again).
 */
export function topicNotebook(
  w: MemoryWords,
  store: MemoryStore,
  o: { now: number; exclude?: Set<string>; limit?: number; quietDays?: number; random?: () => number },
): { text: string; ids: string[] } {
  const t = w.m.topics;
  const ex = o.exclude ?? new Set<string>();
  const limit = o.limit ?? 3;
  const rnd = o.random ?? Math.random;
  const md = (at: number) => {
    const d = new Date(at);
    return fill(w.lang.date.monthDay!, { month: d.getMonth() + 1, day: d.getDate() });
  };
  const lines: string[] = [];
  const ids: string[] = [];
  // a new order each time (always taking the first, she kept on about the same thing; 2026-11-19)
  const open = store.events({ openOnly: true, limit: 20 }).filter((e) => !ex.has(e.id));
  for (let i = open.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [open[i], open[j]] = [open[j]!, open[i]!];
  }
  for (const e of open) {
    if (lines.length >= limit - 1) break;
    lines.push(fill(t.open, { date: md(e.occurred_at), topic: e.topic, note: e.open_note ? fill(t.openNote, { note: e.open_note }) : '' }));
    ids.push(e.id);
  }
  const quiet = (o.quietDays ?? 14) * 86_400_000;
  const old = store
    .memories()
    .filter((m) => !ex.has(m.kindId))
    .map((m) => ({ m, latest: Math.max(0, ...store.eventsByIds(m.eventIds).map((e) => e.occurred_at)) }))
    .filter((x) => x.latest > 0 && o.now - x.latest > quiet)
    .sort((a, b) => b.latest - a.latest)[0];
  if (old) {
    lines.push(fill(t.quiet, { kind: old.m.kind, date: md(old.latest) }));
    ids.push(old.m.kindId);
  }
  if (!lines.length) return { text: '', ids: [] };
  return { text: [t.title, ...lines].join('\n'), ids };
}
