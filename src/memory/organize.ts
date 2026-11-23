/**
 * Organizing memory (2026-11-16, decided by testing on six months of made-up conversations).
 * New events, oldest first, one at a time:
 *   1. Same story? The stories with closeness of at least candidateMin (top 3) are put to the model.
 *   2. Otherwise a new story, with a kind (from the kinds there are, or a new one).
 * Then only kinds whose events changed are merged again into one text, from all their events, with a vector.
 * Not added onto the old text: rebuilt from the events each time (rewriting rewrites drifts).
 * A kind with one event is not merged: the event is used as it is.
 *
 * The model is called one request at a time (an answer decides the next question), behind the conversation.
 * Stopped midway, it goes on from there next time (what is done shows in the tables).
 */
import type { EmbedService, LlmProvider } from '@arklight/nimbi-kernel';
import { textOf } from '../persona.ts';
import { fill } from '../text.ts';
import type { MemoryWords } from './extract.ts';
import { cosine } from './search.ts';
import type { EventRow, MemoryStore, Quote } from './store.ts';

/** What organizing uses of an event. */
export type MemEvent = { at: number; topic: string; summary: string; details: string[]; quotes: Quote[]; feeling?: string | null };

type Words = Pick<MemoryWords, 'persona' | 'lang' | 'm' | 'l'>;

const dateParts = (t: number) => {
  const d = new Date(t);
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
};
/** A day without the year, as the language says it. */
export const monthDay = (w: Pick<Words, 'lang'>, t: number) => fill(w.lang.date.monthDay!, dateParts(t));

const eventBody = (w: Words, e: MemEvent) => {
  const o = w.m.organize;
  const details = e.details.length ? fill(o.details, { details: e.details.join(w.l.listSep) }) : '';
  const quotes = e.quotes.map((q) => fill(o.quote, { who: q.speaker === 'user' ? w.m.user : w.m.character, text: q.text })).join(' ');
  const feeling = e.feeling ? fill(o.feeling, { feeling: e.feeling }) : '';
  return `${e.summary}${details}${feeling}${quotes ? ` ${quotes}` : ''}`;
};

/** One event as the model sees it, and as a kind with one event is given. */
export function formatEvent(w: Words, e: MemEvent): string {
  return `${monthDay(w, e.at)}: ${eventBody(w, e)}`;
}

/** For merging: with the year (so records across a new year are not taken out of order). */
export function formatEventWithYear(w: Words, e: MemEvent): string {
  return `${fill(w.lang.date.yearMonthDay!, dateParts(e.at))}: ${eventBody(w, e)}`;
}

export const memEvent = (e: EventRow): MemEvent => ({ at: e.occurred_at, topic: e.topic, summary: e.summary, details: e.details, quotes: e.quotes, feeling: e.feeling });

// ---------------------------------------------------------------- same story?

const SAME_STORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['same', 'reason'],
  properties: { same: { type: ['integer', 'null'] }, reason: { type: 'string' } },
} as const;

/** Which of the candidate stories (chosen by closeness) the new event belongs to; null when none. */
export async function judgeSameStory(w: Words, llm: LlmProvider, e: MemEvent, candidates: MemEvent[][], signal?: AbortSignal): Promise<{ index: number | null; reason: string }> {
  const o = w.m.organize;
  const groups = candidates.map((g, k) => fill(o.group, { n: k + 1, events: g.map((x) => formatEvent(w, x)).join('\n') })).join('\n\n');
  const r = await llm.json<{ same: number | null; reason: string }>({
    system: [{ text: textOf(w.persona, 'same-story'), stable: true }],
    messages: [{ role: 'user', text: fill(o.sameStory, { event: formatEvent(w, e), groups }) }],
    schemaName: 'same_story',
    schema: SAME_STORY_SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 300,
    signal,
  });
  // a number out of range is "another story" (the model's output is not trusted)
  const k = typeof r.same === 'number' && r.same >= 1 && r.same <= candidates.length ? r.same - 1 : null;
  return { index: k, reason: String(r.reason ?? '') };
}

// ---------------------------------------------------------------- kinds

const KIND_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind'],
  properties: { kind: { type: 'string' } },
} as const;

/**
 * A kind that says nothing about what it is about is made from the event's activity or heading instead ("the cat
 * talk" -> "cat"); left as it is when neither works. 2026-11-19: "chatting" swallowed eight separate stories
 * (favourite number, cats, seasons, a promise) and came close to every question.
 */
export function concreteKind(w: Pick<Words, 'l'>, kind: string, e: Pick<EventRow, 'activity' | 'topic'>): string {
  const vague = new RegExp(w.l.vagueKind, 'u');
  if (!vague.test(kind.trim())) return kind;
  for (const c of [e.activity, e.topic]) {
    let k = (c ?? '').trim();
    for (const [re, to] of w.l.kindStrip) k = k.replace(new RegExp(re, 'u'), to);
    k = k.slice(0, 20);
    if (k && !vague.test(k)) return k;
  }
  return kind;
}

/** The kinds shown to the model (not the vague ones: shown, they get used again). */
const usableKinds = (w: Pick<Words, 'l'>, kinds: string[]) => kinds.filter((k) => !new RegExp(w.l.vagueKind, 'u').test(k));

/** A kind for a new story's first heading. An empty answer: the heading itself. */
export async function pickKind(w: Words, llm: LlmProvider, kinds: string[], topic: string, signal?: AbortSignal): Promise<string> {
  const o = w.m.organize;
  const r = await llm.json<{ kind: string }>({
    system: [{ text: textOf(w.persona, 'pick-kind'), stable: true }],
    messages: [{ role: 'user', text: fill(o.pickKind, { kinds: kinds.length ? kinds.join(w.l.listSep) : o.noKinds, topic }) }],
    schemaName: 'activity_kind',
    schema: KIND_SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 100,
    signal,
  });
  return typeof r.kind === 'string' && r.kind.trim() ? r.kind.trim() : topic;
}

// ---------------------------------------------------------------- several at once

const BATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['n', 'story', 'sameAs', 'kind'],
        properties: { n: { type: 'integer' }, story: { type: ['integer', 'null'] }, sameAs: { type: ['integer', 'null'] }, kind: { type: 'string' } },
      },
    },
  },
} as const;

type BatchItem = { n: number; story: number | null; sameAs: number | null; kind: string };

/**
 * Sorts several new events in one request (one at a time takes two requests each). Returns each event's answer
 * (numbered from 1); events without an answer are left out.
 */
export async function assignBatch(w: Words, llm: LlmProvider, events: MemEvent[], stories: { kind: string; events: MemEvent[] }[], kinds: string[], signal?: AbortSignal): Promise<Map<number, BatchItem>> {
  const o = w.m.organize;
  const neu = events.map((e, i) => `${i + 1}. ${formatEvent(w, e)}`).join('\n');
  const old = stories.length ? stories.map((g, k) => fill(o.assignGroup, { n: k + 1, kind: g.kind, events: g.events.map((x) => formatEvent(w, x)).join('\n') })).join('\n\n') : o.noGroups;
  const r = await llm.json<{ items: BatchItem[] }>({
    system: [{ text: textOf(w.persona, 'assign'), stable: true }],
    messages: [{ role: 'user', text: fill(o.assign, { events: neu, groups: old, kinds: kinds.length ? kinds.join(w.l.listSep) : o.noKinds }) }],
    schemaName: 'assign_batch',
    schema: BATCH_SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 200 + 80 * events.length,
    signal,
  });
  const out = new Map<number, BatchItem>();
  // the model's output is not trusted: numbers out of range are dropped
  for (const it of Array.isArray(r.items) ? r.items : []) {
    const n = Number(it?.n);
    if (!Number.isInteger(n) || n < 1 || n > events.length || out.has(n)) continue;
    const story = typeof it.story === 'number' && it.story >= 1 && it.story <= stories.length ? it.story : null;
    const sameAs = typeof it.sameAs === 'number' && it.sameAs >= 1 && it.sameAs < n ? it.sameAs : null;
    out.set(n, { n, story, sameAs, kind: typeof it.kind === 'string' ? it.kind.trim() : '' });
  }
  return out;
}

// ---------------------------------------------------------------- merging

const MERGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['topic', 'text'],
  properties: { topic: { type: 'string' }, text: { type: 'string' } },
} as const;

/** Merges a kind's events (oldest first) into one text. */
export async function mergeEvents(w: Words, llm: LlmProvider, members: MemEvent[], signal?: AbortSignal): Promise<{ topic: string; text: string }> {
  const o = w.m.organize;
  const r = await llm.json<{ topic: string; text: string }>({
    system: [
      { text: textOf(w.persona, 'merge'), stable: true },
      // only when a record has her feeling: kept apart from the facts, in her own words
      ...(members.some((m) => m.feeling) ? [{ text: o.mergeFeeling, stable: true }] : []),
    ],
    messages: [{ role: 'user', text: fill(o.merge, { events: members.map((e) => formatEventWithYear(w, e)).join('\n') }) }],
    schemaName: 'merged_memory',
    schema: MERGE_SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 2000,
    signal,
  });
  return { topic: String(r.topic ?? ''), text: String(r.text ?? '') };
}

// ---------------------------------------------------------------- organizing

export type OrganizeReport = {
  /** Events put into a story. */
  joined: number;
  /** New stories. */
  newStories: number;
  /** New kinds. */
  newKinds: string[];
  /** Kinds merged again. */
  rebuilt: string[];
  /** Kinds gone with their events. */
  removed: number;
};

/** Stories less close than this are another story without asking (0.55 in testing). */
export const STORY_CANDIDATE_MIN = 0.55;

/**
 * Sorts events not organized yet into stories and kinds, and merges again the kinds whose events changed.
 * Events without a vector yet wait for the next time. Nothing is written while the model is asked; each write is a
 * short transaction of its own.
 */
export async function organizeMemories(
  w: Words,
  llm: LlmProvider,
  store: MemoryStore,
  embed: EmbedService,
  modelId: string,
  opts: {
    signal?: AbortSignal;
    candidateMin?: number;
    /** Which events to sort (default: all not organized). The mid-term's overflow goes into long-term memory this way. */
    only?: (e: EventRow) => boolean;
    /** Sort several in one request (assignBatch). */
    batch?: boolean;
  } = {},
): Promise<OrganizeReport> {
  const report: OrganizeReport = { joined: 0, newStories: 0, newKinds: [], rebuilt: [], removed: 0 };
  const signal = opts.signal;
  const active = store.embeddingModels().find((m) => m.status === 'active')?.id;
  // not with a model other than the one in use (closeness would mean something else)
  if (active !== modelId) return report;

  report.removed = store.removeEmptyStories();
  const vec = store.vectors(modelId);
  const min = opts.candidateMin ?? STORY_CANDIDATE_MIN;
  const candidatesOf = (v: Float32Array) =>
    store
      .stories()
      .map((s) => ({ s, cos: Math.max(...s.eventIds.map((id) => (vec.has(id) ? cosine(v, vec.get(id)!) : -1))) }))
      .filter((c) => c.cos >= min)
      .sort((a, b) => b.cos - a.cos)
      .slice(0, 3);
  /** One at a time: same story? if not, a kind (one or two requests) */
  const one = async (e: EventRow, v: Float32Array) => {
    const cands = candidatesOf(v);
    if (cands.length) {
      const groups = cands.map((c) => store.eventsByIds(c.s.eventIds).map(memEvent));
      const j = await judgeSameStory(w, llm, memEvent(e), groups, signal);
      if (j.index !== null) {
        if (store.joinStory(e.id, cands[j.index]!.s.id)) report.joined++;
        return;
      }
    }
    const kind = concreteKind(w, await pickKind(w, llm, usableKinds(w, store.kinds()), e.topic, signal), e);
    const made = store.newStory(e.id, kind);
    if (made.story) report.newStories++;
    if (made.newKind) report.newKinds.push(kind);
  };
  const todo = store.unorganizedEvents().filter((e) => vec.has(e.id) && (!opts.only || opts.only(e)));
  if (opts.batch && todo.length > 1) {
    // the close stories: each new event's top 3 together
    const seen = new Map<string, { id: string; kindId: string; eventIds: string[] }>();
    for (const e of todo) for (const c of candidatesOf(vec.get(e.id)!)) seen.set(c.s.id, c.s);
    const cands = [...seen.values()];
    const kindName = store.kindNames();
    const groups = cands.map((s) => ({ kind: kindName.get(s.kindId) ?? '', events: store.eventsByIds(s.eventIds).map(memEvent) }));
    const ans = await assignBatch(w, llm, todo.map(memEvent), groups, usableKinds(w, store.kinds()), signal);
    if (signal?.aborted) return report;
    const storyOf = (id: string) => store.stories().find((s) => s.eventIds.includes(id))?.id;
    for (const [i, e] of todo.entries()) {
      const a = ans.get(i + 1);
      if (!a) {
        await one(e, vec.get(e.id)!); // only those without an answer, one at a time
        continue;
      }
      const target = a.story !== null ? cands[a.story - 1]!.id : a.sameAs !== null ? storyOf(todo[a.sameAs - 1]!.id) : undefined;
      if (target) {
        if (store.joinStory(e.id, target)) report.joined++;
        continue;
      }
      const kind = concreteKind(w, a.kind || (await pickKind(w, llm, usableKinds(w, store.kinds()), e.topic, signal)), e);
      const made = store.newStory(e.id, kind);
      if (made.story) report.newStories++;
      if (made.newKind) report.newKinds.push(kind);
    }
  } else {
    for (const e of todo) {
      if (signal?.aborted) return report;
      await one(e, vec.get(e.id)!);
    }
  }

  // merge again only the kinds whose events changed (the saved text's events differ from the kind's now)
  for (const k of store.staleMemories(modelId)) {
    if (signal?.aborted) return report;
    if (k.need === 'vector') {
      // after a change of model: the text stays, only its vector is made
      const m = store.memories().find((x) => x.kindId === k.kindId);
      if (!m) continue;
      const [mv] = m.eventIds.length === 1 && vec.has(m.eventIds[0]!) ? [vec.get(m.eventIds[0]!)!] : await embed.embed([m.text], 'doc');
      store.putMemoryVector(k.kindId, modelId, mv!);
      continue;
    }
    const members = store.eventsByIds(k.eventIds); // oldest first (as in the table; checked again when saving)
    if (!members.length) continue;
    let topic: string;
    let text: string;
    let v: Float32Array | undefined;
    if (members.length === 1) {
      const e = members[0]!;
      topic = `${monthDay(w, e.occurred_at)} ${e.topic}`;
      text = formatEvent(w, memEvent(e));
      v = vec.get(e.id);
    } else {
      ({ topic, text } = await mergeEvents(w, llm, members.map(memEvent), signal));
      if (!text.trim()) continue; // an empty answer is not saved; next time again
    }
    if (!v) [v] = await embed.embed([text], 'doc');
    if (signal?.aborted) return report;
    if (store.putMemory(k.kindId, { topic, text, eventIds: members.map((e) => e.id) }, modelId, v!)) report.rebuilt.push(k.name);
  }
  return report;
}
