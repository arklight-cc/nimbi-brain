/**
 * Extraction: what to remember, taken from the conversation log.
 * The memory model does the reading; code checks the form and the rules, and drops what was made up
 * (quotes that are not in the log, facts from the wrong speaker). The instructions are the persona's.
 */
import type { LlmProvider } from '@arklight/nimbi-kernel';
import type { Lang } from '../lang.ts';
import type { Persona } from '../persona.ts';
import { textOf } from '../persona.ts';
import { fill } from '../text.ts';
import { contentAfterSmallTalk } from '../initiative.ts';
import type { ConversationLog, SessionRow, TurnRow } from './log.ts';
import type { EventRow, FactView, MemoryStore, NewEvent, Outcome, Precision, Quote } from './store.ts';

/** The persona and language pack, checked to have what memory needs. */
export type MemoryWords = {
  persona: Persona;
  lang: Lang;
  m: NonNullable<Persona['memory']>;
  l: NonNullable<Lang['memory']>;
};

/** Checks that the persona and the language pack have what memory needs. */
export function memoryWords(persona: Persona, lang: Lang): MemoryWords {
  if (!persona.memory) throw new Error('the persona has no [memory]');
  if (!lang.memory) throw new Error(`the language pack "${lang.code}" has no [memory]`);
  for (const k of ['day', 'monthDay', 'yearMonthDay', 'monthDayWeekday'] as const) if (!lang.date[k]) throw new Error(`the language pack "${lang.code}" has no date.${k}`);
  if (!lang.phrases) throw new Error(`the language pack "${lang.code}" has no [phrases]`);
  return { persona, lang, m: persona.memory, l: lang.memory };
}

export type ExtractedEvent = {
  topic: string;
  origin: 'observed' | 'told';
  /** For told: how many days ago (null when unknown). */
  daysAgo: number | null;
  precision: Precision;
  summary: string;
  body: string;
  participants: string[];
  activity: string;
  outcome: Outcome;
  actor: 'user' | 'character';
  details: string[];
  quotes: Quote[];
  open: boolean;
  openNote?: string;
  /** Her feeling (one sentence, her view). Only when extracted with her character. */
  feeling?: string;
  /** The person asked to keep it secret (2026-11-25). */
  secret?: boolean;
  turnFrom: number;
  turnTo: number;
};

export type ExtractedFact = { key: string; short: string; body: string; basis: 'explicit' | 'guess'; turn: number };

export type Extraction = {
  events: ExtractedEvent[];
  facts: ExtractedFact[];
  /** What she said about herself (likes, opinions, her setting). A candidate first, fixed when said again on another day. */
  characterFacts: ExtractedFact[];
  /** Ids of stories still going on that ended in this conversation. */
  closed: string[];
  /** Parts not remembered, and why (greetings only, ...). For checking. */
  skipped: { turnFrom: number; turnTo: number; reason: string }[];
  /** Promises to talk or do something at a time (2026-11-26): what, in how many days, at what time ("HH:MM" or ""). */
  plans?: { what: string; inDays: number | null; time: string; turn: number }[];
};

const str = { type: 'string' } as const;
const int = { type: 'integer' } as const;
export const EXTRACTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['events', 'facts', 'characterFacts', 'closed', 'skipped', 'plans'],
  properties: {
    events: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['topic', 'origin', 'daysAgo', 'precision', 'summary', 'body', 'participants', 'activity', 'outcome', 'actor', 'details', 'quotes', 'open', 'openNote', 'secret', 'turnFrom', 'turnTo'],
        properties: {
          topic: str,
          origin: { type: 'string', enum: ['observed', 'told'] },
          daysAgo: { type: ['integer', 'null'] },
          precision: { type: 'string', enum: ['exact', 'day', 'week', 'month'] },
          summary: str,
          body: str,
          participants: { type: 'array', items: str },
          activity: str,
          outcome: { type: 'string', enum: ['success', 'failure', 'neutral'] },
          actor: { type: 'string', enum: ['user', 'character'] },
          details: { type: 'array', items: str },
          quotes: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['speaker', 'text', 'replyTo'],
              properties: { speaker: { type: 'string', enum: ['user', 'character'] }, text: str, replyTo: str },
            },
          },
          open: { type: 'boolean' },
          openNote: str,
          secret: { type: 'boolean' },
          turnFrom: int,
          turnTo: int,
        },
      },
    },
    facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'short', 'body', 'basis', 'turn'],
        properties: { key: str, short: str, body: str, basis: { type: 'string', enum: ['explicit', 'guess'] }, turn: int },
      },
    },
    characterFacts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'short', 'body', 'turn'],
        properties: { key: str, short: str, body: str, turn: int },
      },
    },
    closed: { type: 'array', items: str },
    plans: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['what', 'inDays', 'time', 'turn'],
        properties: { what: str, inDays: { type: ['integer', 'null'] }, time: str, turn: int },
      },
    },
    skipped: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['turnFrom', 'turnTo', 'reason'],
        properties: { turnFrom: int, turnTo: int, reason: str },
      },
    },
  },
} as const;

/**
 * With a field for her feeling (2026-11-19, the owner's idea). The facts stay exact in their fields; only the
 * feeling is her view (all of it in her view lost details and turned assumptions into facts).
 */
export function extractionSchema(feelings: boolean): Record<string, unknown> {
  if (!feelings) return EXTRACTION_SCHEMA as unknown as Record<string, unknown>;
  const ev = EXTRACTION_SCHEMA.properties.events.items;
  return {
    ...EXTRACTION_SCHEMA,
    properties: {
      ...EXTRACTION_SCHEMA.properties,
      events: { ...EXTRACTION_SCHEMA.properties.events, items: { ...ev, required: [...ev.required, 'feeling'], properties: { ...ev.properties, feeling: str } } },
    },
  };
}

const p2 = (n: number) => String(n).padStart(2, '0');
export const hm = (t: number) => {
  const d = new Date(t);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
};
/** A day with the year, as the language says it. */
export function dayText(w: Pick<MemoryWords, 'lang'>, t: number): string {
  const d = new Date(t);
  return fill(w.lang.date.day!, { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), weekday: w.lang.date.weekdays[d.getDay()]! });
}

/** People other than the owner who speak (id -> name, e.g. { claude: 'Claude' }). */
export type SpeakerNames = Record<string, string>;
/** The name, when the line is from a named person other than the owner. */
export const otherName = (t: Pick<TurnRow, 'role' | 'speaker_id'>, names: SpeakerNames = {}) => (t.role === 'user' && t.speaker_id ? names[t.speaker_id] : undefined);

/** Names, each quoted, run together. */
export const quoted = (w: Pick<MemoryWords, 'm'>, items: string[]) => items.map((text) => fill(w.m.quote, { text })).join('');

/** Only when someone other than the owner speaks in the record (with the owner alone, nothing changes). */
export function othersNote(w: MemoryWords, turns: Pick<TurnRow, 'role' | 'speaker_id'>[], names: SpeakerNames = {}): string {
  const who = [...new Set(turns.map((t) => otherName(t, names)).filter((n): n is string => !!n))];
  if (!who.length) return '';
  return fill(textOf(w.persona, 'extract-others'), { list: quoted(w, who) });
}

/** The record as given to the model. */
export function formatTurns(w: MemoryWords, turns: TurnRow[], names: SpeakerNames = {}): string {
  return turns
    .map((t) => {
      const who = t.role === 'user' ? (otherName(t, names) ?? w.m.user) : t.role === 'assistant' ? w.m.character : w.m.event;
      const tag = t.interrupted ? w.m.interrupted : t.kind === 'backchannel' ? w.m.backchannel : '';
      return `[${t.id}] ${hm(t.started_at)} ${who}${tag}: ${t.text}`;
    })
    .join('\n');
}

export function buildExtractMessage(w: MemoryWords, turns: TurnRow[], facts: FactView[], open: EventRow[], self: FactView[] = [], names: SpeakerNames = {}): string {
  const x = w.m.extract;
  const list = (fs: FactView[]) => (fs.length ? fs.map((f) => fill(x.fact, { key: f.key, short: f.short })).join('\n') : x.noFacts);
  return fill(x.request, {
    date: dayText(w, turns[0]!.started_at),
    facts: list(facts),
    self: list(self),
    open: open.length ? open.map((e) => fill(x.open, { id: e.id, topic: e.topic, note: e.open_note ?? '' })).join('\n') : x.noOpen,
    turns: formatTurns(w, turns, names),
  });
}

/** Evens out text before comparing (marks removed, lower case). */
export const norm = (w: Pick<MemoryWords, 'l'>, s: string) => s.replace(new RegExp(w.l.strip, 'gu'), '').toLowerCase();

/**
 * Whether a short text appears in a line, allowing for rewording: how many of its two-character pieces are in it (0 to 1).
 * "辛いものが好き" and "辛いの好き？" overlap; a name and a line that does not say it do not.
 */
export function overlap(w: Pick<MemoryWords, 'l'>, short: string, text: string): number {
  const bi = (s: string) => {
    const n = norm(w, s);
    const out = new Set<string>();
    for (let i = 0; i + 1 < n.length; i++) out.add(n.slice(i, i + 2));
    if (n.length === 1) out.add(n);
    return out;
  };
  const a = bi(short);
  if (a.size === 0) return 0;
  const b = bi(text);
  let hit = 0;
  for (const x of a) if (b.has(x)) hit++;
  return hit / a.size;
}

/**
 * Date words for what is coming, in what the owner said ("next Monday", "tomorrow", "November 25"), and what
 * must be in the output for each to count as kept. 2026-11-19: the model rewrote "the dentist next Monday" as
 * "the dentist this evening".
 */
export function futureDates(w: Pick<MemoryWords, 'l'>, text: string): { phrase: string; parts: string[] }[] {
  const out: { phrase: string; parts: string[] }[] = [];
  for (const d of w.l.dates)
    for (const m of text.matchAll(new RegExp(d.pattern, 'gu'))) {
      const parts = d.parts.flatMap((p) => {
        let ok = true;
        const s = p.replace(/\{(#?)(\d+)\}/g, (_, num: string, n: string) => {
          const g = m[Number(n)];
          if (g === undefined || g === '') ok = false;
          return num ? String(Number(g)) : (g ?? '');
        });
        return ok ? [s] : [];
      });
      out.push({ phrase: m[0], parts });
    }
  const seen = new Set<string>();
  return out.filter((d) => !seen.has(d.parts.join()) && seen.add(d.parts.join()));
}

/** The owner's date words that are in none of the event's summary, body, details and open note. */
export function lostDates(w: Pick<MemoryWords, 'l'>, e: Pick<ExtractedEvent, 'summary' | 'body' | 'details' | 'openNote'>, span: Pick<TurnRow, 'role' | 'text'>[]): string[] {
  // ways of writing the same word count as the same
  const flat = (s: string) => {
    let t = s.normalize('NFKC');
    for (const [a, b] of w.l.dateSame) t = t.split(a).join(b);
    return t.replace(/\s/g, '');
  };
  const out = flat(`${e.summary} ${e.body} ${e.details.join(' ')} ${e.openNote ?? ''}`);
  const said = span.filter((t) => t.role === 'user').map((t) => t.text).join('\n');
  return futureDates(w, flat(said))
    .filter((d) => !d.parts.every((p) => out.includes(flat(p))))
    .map((d) => d.phrase);
}

/** At least this much overlap: that speaker said it. */
const SAID = 0.3;

/**
 * Whether the owner's lines in a stretch are all greetings and backchannels (the same greeting every time is not
 * remembered). A safety net behind the model: any line with 4 or more characters of content left makes it false.
 */
export function isSmallTalkOnly(w: MemoryWords, span: Pick<TurnRow, 'role' | 'text'>[]): boolean {
  return span.filter((t) => t.role === 'user').every((t) => contentAfterSmallTalk(t.text, w.lang.phrases!) < 4);
}

/** The summary rules. Returns what is broken (empty when nothing). */
export function checkSummary(w: MemoryWords, e: Pick<ExtractedEvent, 'summary' | 'activity' | 'outcome'>): string[] {
  const x = w.m.extract;
  const out: string[] = [];
  if (!norm(w, e.summary).includes(norm(w, e.activity))) out.push(fill(x.noActivity, { activity: e.activity }));
  if (e.outcome !== 'neutral' && !new RegExp(w.l.result, 'u').test(e.summary)) out.push(x.noResult);
  if (!new RegExp(w.l.when, 'u').test(e.summary)) out.push(x.noWhen);
  return out;
}

/**
 * Checks the model's output and makes it usable. Line numbers outside the record are clamped. Quotes are kept
 * only if they are in the record (no made-up quotes). violations: broken summary rules (asked again once).
 */
export function sanitize(
  w: MemoryWords,
  raw: unknown,
  turns: TurnRow[],
  openIds: string[],
  /** The last check after asking again: no more asking; what code can fix, it fixes. */
  final = false,
  names: SpeakerNames = {},
): { value: Extraction; dropped: string[]; violations: string[] } {
  const x = w.m.extract;
  const about = (topic: string, problem: string) => fill(x.about, { topic, problem });
  const future = new RegExp(w.l.future, 'u');
  const past = new RegExp(w.l.past, 'u');
  const todayOnly = new RegExp(w.l.todayOnly, 'u');
  const dropped: string[] = [];
  const violations: string[] = [];
  const r = (raw ?? {}) as Record<string, unknown>;
  const ids = turns.map((t) => t.id);
  const lo = Math.min(...ids);
  const hi = Math.max(...ids);
  const clampId = (n: unknown) => Math.min(hi, Math.max(lo, Math.round(Number(n) || lo)));
  const s = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  // a single object where an array should be (a real model returned "facts": {...}): one item. An empty {} is none
  const arr = (v: unknown): Record<string, unknown>[] => {
    if (Array.isArray(v)) return v as Record<string, unknown>[];
    if (v && typeof v === 'object' && Object.keys(v).length > 0) return [v as Record<string, unknown>];
    return [];
  };
  const oneOf = <T extends string>(v: unknown, ok: readonly T[], def: T): T => (ok.includes(v as T) ? (v as T) : def);

  const events: ExtractedEvent[] = [];
  const codeSkipped: Extraction['skipped'] = [];
  for (const e of arr(r.events)) {
    const topic = s(e.topic, 60);
    const summary = s(e.summary, 400);
    const activity = s(e.activity, 40);
    if (!topic || !summary || !activity) {
      dropped.push('an event (empty topic, summary or activity)');
      continue;
    }
    let from = clampId(e.turnFrom);
    let to = clampId(e.turnTo);
    if (from > to) [from, to] = [to, from];
    const span = turns.filter((t) => t.id >= from && t.id <= to);
    if (isSmallTalkOnly(w, span)) {
      // the model made an event like "the call started" (it happened with a real model)
      codeSkipped.push({ turnFrom: span[0]?.id ?? from, turnTo: span.at(-1)?.id ?? to, reason: `greetings and backchannels only ("${topic}" removed by the code's check)` });
      continue;
    }
    const quotes: Quote[] = [];
    for (const q of arr(e.quotes).slice(0, 3)) {
      const text = s(q.text, 200);
      const speaker = q.speaker === 'character' ? 'character' : 'user';
      const role = speaker === 'character' ? 'assistant' : 'user';
      const found = text && turns.some((t) => t.role === role && norm(w, t.text).includes(norm(w, text)));
      if (found) quotes.push({ speaker, text, replyTo: s(q.replyTo, 100) || undefined });
      else if (text) dropped.push(`a quote not in the record "${text}"`);
    }
    const origin = oneOf(e.origin, ['observed', 'told'] as const, 'observed');
    const days = Number(e.daysAgo);
    const ev: ExtractedEvent = {
      topic,
      origin,
      daysAgo: origin === 'told' && Number.isFinite(days) && days >= 0 ? Math.round(days) : origin === 'observed' ? 0 : null,
      precision: origin === 'observed' ? 'exact' : oneOf(e.precision, ['day', 'week', 'month'] as const, 'month'),
      summary,
      body: s(e.body, 1000) || summary,
      participants: arr(e.participants).map((p) => s(p, 30)).filter(Boolean).slice(0, 8),
      activity,
      outcome: oneOf(e.outcome, ['success', 'failure', 'neutral'] as const, 'neutral'),
      actor: e.actor === 'character' ? 'character' : 'user',
      details: arr(e.details).map((d) => s(d, 100)).filter(Boolean).slice(0, 12),
      quotes,
      open: e.open === true,
      openNote: e.open === true ? s(e.openNote, 200) : undefined,
      feeling: s(e.feeling, 120) || undefined,
      secret: e.secret === true,
      turnFrom: span[0]?.id ?? from,
      turnTo: span.at(-1)?.id ?? to,
    };
    for (const v of checkSummary(w, ev)) violations.push(about(topic, v));
    // a real model wrote "the dentist tomorrow" with open=false
    if (!ev.open && future.test(`${ev.summary} ${ev.details.join(' ')}`)) violations.push(about(topic, x.futureNotOpen));
    // a real model counted the days up to "an interview next Monday" back as days ago
    const text = `${ev.summary} ${ev.details.join(' ')}`;
    if (ev.origin === 'told' && (ev.daysAgo ?? 0) > 0 && future.test(text) && !past.test(text)) {
      dropped.push(`"${topic}": a plan dated ${ev.daysAgo} days ago; made the day it was told`);
      ev.daysAgo = 0;
    }
    // the owner's date words lost: asked again; still lost after that, they are added to the details as said
    const lost = lostDates(w, ev, span);
    if (lost.length && final) {
      ev.details.push(...lost.map((phrase) => fill(x.lostDate, { phrase })));
      dropped.push(`"${topic}": the owner's dates "${lost.join('", "')}" were lost; added to the details`);
    } else if (lost.length) {
      violations.push(about(topic, fill(x.lostDates, { dates: quoted(w, lost) })));
    }
    events.push(ev);
  }

  const facts: ExtractedFact[] = [];
  for (const f of arr(r.facts)) {
    const key = s(f.key, 40);
    const short = s(f.short, 30);
    if (!key || !short) {
      dropped.push('a fact (empty key or value)');
      continue;
    }
    if (todayOnly.test(short)) {
      // a real model made "very sleepy today" a fact about health
      dropped.push(`a state for that day only "${key}=${short}"`);
      continue;
    }
    const turn = clampId(f.turn);
    // what she said is not a fact about the owner (a real model took a name she called them as their nickname):
    // a fact cited from her line, found in none of the owner's lines, is dropped
    const cited = turns.find((t) => t.id === turn);
    const inUser = turns.some((t) => t.role === 'user' && !otherName(t, names) && overlap(w, short, t.text) >= SAID);
    if (cited?.role === 'assistant' && !inUser) {
      dropped.push(`a fact from her own line "${key}=${short}"`);
      continue;
    }
    // nor what someone else said (2026-11-19: Claude's favourite number became the owner's)
    const other = cited && otherName(cited, names);
    if (other && !inUser) {
      dropped.push(`a fact from ${other}'s line "${key}=${short}"`);
      continue;
    }
    facts.push({ key, short, body: s(f.body, 400) || short, basis: f.basis === 'guess' ? 'guess' : 'explicit', turn });
  }

  const characterFacts: ExtractedFact[] = [];
  for (const f of arr(r.characterFacts)) {
    const key = s(f.key, 40);
    const short = s(f.short, 30);
    if (!key || !short) {
      dropped.push('something about herself (empty key or value)');
      continue;
    }
    const turn = clampId(f.turn);
    // the owner's line is not about her (the fact check above, the other way round)
    const cited = turns.find((t) => t.id === turn);
    const inChar = turns.some((t) => t.role === 'assistant' && overlap(w, short, t.text) >= SAID);
    const inUser = turns.some((t) => t.role === 'user' && overlap(w, short, t.text) >= SAID);
    if (cited?.role === 'user' && inUser && !inChar) {
      dropped.push(`something about herself from the owner's line "${key}=${short}"`);
      continue;
    }
    if (!turns.some((t) => t.role === 'assistant')) {
      dropped.push(`something about herself where she did not speak "${key}=${short}"`);
      continue;
    }
    characterFacts.push({ key, short, body: s(f.body, 400) || short, basis: 'guess', turn });
  }

  const closed = (Array.isArray(r.closed) ? r.closed : []).filter((id): id is string => typeof id === 'string' && openIds.includes(id));
  const skipped = arr(r.skipped)
    .map((k) => ({ turnFrom: clampId(k.turnFrom), turnTo: clampId(k.turnTo), reason: s(k.reason, 100) }))
    .filter((k) => k.reason);
  skipped.push(...codeSkipped);
  const plans = arr(r.plans)
    .map((k) => ({ what: s(k.what, 120), inDays: typeof k.inDays === 'number' && k.inDays >= 0 && k.inDays <= 60 ? Math.round(k.inDays) : null, time: /^\d{1,2}:\d{2}$/.test(String(k.time ?? '')) ? String(k.time) : '', turn: clampId(k.turn) }))
    .filter((k) => k.what && (k.inDays !== null || k.time));
  // what a fact the owner stated came from is an event too (a real model gave the fact and no event): asked again once
  for (const f of facts) {
    if (f.basis !== 'explicit') continue;
    const covered = events.some((e) => e.turnFrom <= f.turn && f.turn <= e.turnTo);
    if (!covered) violations.push(fill(x.factUncovered, { key: f.key, turn: f.turn }));
  }
  return { value: { events, facts, characterFacts, closed, skipped, plans }, dropped, violations };
}

/** How much one call reads (characters), cut between lines. */
const CHUNK_CHARS = 4000;

/** Splits lines into runs of at most max characters. A single longer line is a run of its own. */
export function chunksByChars<T extends { text: string }>(turns: T[], max: number): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let size = 0;
  for (const t of turns) {
    const n = [...t.text].length;
    if (cur.length && size + n > max) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(t);
    size += n;
  }
  if (cur.length) out.push(cur);
  return out;
}
const DAY = 86_400_000;

export type ExtractReport = {
  sessionId: string;
  turns: number;
  events: { id: string; topic: string; open: boolean; summary: string; details: string[]; quotes: Quote[]; openNote?: string }[];
  facts: { key: string; short: string; change: 'added' | 'updated' | 'same' | 'candidate' | 'promoted' | 'ignored'; subject?: 'character' }[];
  closed: string[];
  skipped: Extraction['skipped'];
  dropped: string[];
  /** Summary rules still broken after asking again. */
  violations: string[];
  /** Whether it was asked again for broken rules. */
  retried: boolean;
  /** The model's raw output (the last one; for checking). */
  raw?: unknown;
  /** Promises made (when, with whom, what). */
  plans: Plan[];
};

/** A promise: what, with whom (their id), and when (ms; at: the day only when time was not said). */
export type Plan = { what: string; with: string; at: number; dayOnly: boolean; madeAt: number };

/** When a promise is: the day it was made plus inDays, at the time said (no time: noon of that day, dayOnly). */
export function planTime(madeAt: number, inDays: number | null, time: string): { at: number; dayOnly: boolean } {
  const d = new Date(madeAt);
  d.setDate(d.getDate() + (inDays ?? 0));
  const m = time.match(/^(\d{1,2}):(\d{2})$/);
  if (m) d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  else d.setHours(12, 0, 0, 0);
  // a time today that has passed already means tomorrow ("at 10" said at 23:00)
  if (m && inDays === null && d.getTime() < madeAt) d.setDate(d.getDate() + 1);
  return { at: d.getTime(), dayOnly: !m };
}

export type ExtractOptions = {
  /** Her character (personaTraits): with it, her feeling about each event is written too. */
  character?: string;
  /** People other than the owner; their lines are given under their names. */
  names?: SpeakerNames;
  /** The owner's id (a promise made in her own line, or an unmarked one, is with them). */
  ownerId?: string;
};

/** Extracts one run of lines, without saving. Broken summary rules: asked again once, saying what was broken. */
export async function extractOnce(
  w: MemoryWords,
  llm: LlmProvider,
  turns: TurnRow[],
  facts: FactView[],
  open: EventRow[],
  signal?: AbortSignal,
  self: FactView[] = [],
  o: ExtractOptions = {},
) {
  const names = o.names ?? {};
  const openIds = open.map((e) => e.id);
  const others = othersNote(w, turns, names);
  const ask = (extra?: string) =>
    llm.json({
      system: [
        { text: textOf(w.persona, 'extract'), stable: true },
        ...(o.character ? [{ text: `${textOf(w.persona, 'extract-feeling')}\n\n${o.character}`, stable: true }] : []),
        ...(others ? [{ text: others, stable: true }] : []),
      ],
      messages: [{ role: 'user', text: buildExtractMessage(w, turns, facts, open, self, names) + (extra ? `\n\n${extra}` : '') }],
      schemaName: 'memory_extraction',
      schema: extractionSchema(!!o.character),
      maxOutputTokens: 3000,
      signal,
    });
  const raw1 = await ask();
  const first = sanitize(w, raw1, turns, openIds, false, names);
  if (first.violations.length === 0) return { ...first, retried: false, raw: raw1 };
  const raw2 = await ask(fill(w.m.extract.retry, { problems: first.violations.map((v) => `- ${v}`).join('\n') }));
  const second = sanitize(w, raw2, turns, openIds, true, names);
  return { ...second, retried: true, raw: raw2 };
}

/** Extracts and saves what is not extracted yet of one conversation. dryRun: returns without saving. */
export async function extractSession(
  w: MemoryWords,
  llm: LlmProvider,
  log: ConversationLog,
  store: MemoryStore,
  sessionId: string,
  opts: ExtractOptions & {
    dryRun?: boolean;
    signal?: AbortSignal;
    /**
     * The last topic may still be going on (extracting in the middle of a conversation because enough piled up):
     * events reaching the last lines are not saved; the next extraction starts from that topic's first line.
     */
    holdLastTopic?: boolean;
  } = {},
): Promise<ExtractReport | null> {
  const pending = log.turnsAfter(sessionId, store.progress(sessionId));
  if (pending.length === 0) return null;
  const report: ExtractReport = { sessionId, turns: pending.length, events: [], facts: [], closed: [], skipped: [], dropped: [], violations: [], retried: false, plans: [] };
  const chunks = chunksByChars(pending, CHUNK_CHARS);
  for (const [ci, chunk] of chunks.entries()) {
    const open = store.events({ openOnly: true, limit: 20 });
    const { value, dropped, violations, retried, raw } = await extractOnce(w, llm, chunk, store.facts(), open, opts.signal, store.facts('character'), opts);
    let progressId = chunk.at(-1)!.id;
    if (opts.holdLastTopic && ci === chunks.length - 1) {
      // events reaching either of the last two lines: a topic that may still be going on
      const tailFrom = chunk.at(-2)?.id ?? chunk.at(-1)!.id;
      const going = value.events.filter((e) => e.turnTo >= tailFrom);
      const holdFrom = going.length ? Math.min(...going.map((e) => e.turnFrom)) : undefined;
      // not when nothing would be left to save (a conversation on one topic would never be saved)
      if (holdFrom !== undefined && holdFrom > chunk[0]!.id) {
        value.events = value.events.filter((e) => e.turnFrom < holdFrom);
        value.facts = value.facts.filter((f) => f.turn < holdFrom);
        value.characterFacts = value.characterFacts.filter((f) => f.turn < holdFrom);
        value.skipped = value.skipped.filter((k) => k.turnFrom < holdFrom);
        value.plans = value.plans?.filter((k) => k.turn < holdFrom);
        progressId = Math.max(...chunk.filter((t) => t.id < holdFrom).map((t) => t.id));
      }
    }
    report.dropped.push(...dropped);
    report.violations.push(...violations);
    report.retried ||= retried;
    report.raw = raw;
    report.skipped.push(...value.skipped);
    const at = (id: number) => (chunk.find((t) => t.id === id) ?? chunk[0]!).started_at;
    const save = () => {
      for (const e of value.events) {
        const base = at(e.turnFrom);
        const ev: NewEvent = {
          session_id: sessionId,
          origin: e.origin,
          occurred_at: e.origin === 'told' && e.daysAgo !== null ? base - e.daysAgo * DAY : base,
          occurred_precision: e.precision,
          summary: e.summary,
          body: e.body,
          participants: e.participants,
          activity: e.activity,
          outcome: e.outcome,
          actor: e.actor,
          source_turn_from: e.turnFrom,
          source_turn_to: e.turnTo,
          topic: e.topic,
          details: e.details,
          quotes: e.quotes,
          open: e.open,
          open_note: e.openNote ?? null,
          feeling: e.feeling ?? null,
          // whose secret: who said it (the first line of someone in its span)
          secret_of: e.secret ? (chunk.find((t) => t.role === 'user' && t.id >= e.turnFrom && t.id <= e.turnTo && t.speaker_id)?.speaker_id ?? null) : null,
        };
        const id = opts.dryRun ? '(dry run)' : store.addEvent(ev);
        report.events.push({ id, topic: e.topic, open: e.open, summary: e.summary, details: e.details, quotes: e.quotes, openNote: e.openNote });
      }
      for (const f of value.facts) {
        const input = { key: f.key, short: f.short, body: f.body, sessionId, sourceTurnId: f.turn, statedAt: at(f.turn) };
        const change = opts.dryRun ? (f.basis === 'guess' ? 'candidate' : 'added') : f.basis === 'guess' ? store.observeCandidate(input) : store.stateFact(input);
        report.facts.push({ key: f.key, short: f.short, change });
      }
      for (const f of value.characterFacts) {
        // her likes are often passing ideas: a candidate first, fixed when said again on another day
        const input = { key: f.key, short: f.short, body: f.body, sessionId, sourceTurnId: f.turn, statedAt: at(f.turn), subject: 'character' };
        const change = opts.dryRun ? 'candidate' : store.observeCandidate(input);
        report.facts.push({ key: f.key, short: f.short, change, subject: 'character' });
      }
      for (const id of value.closed) {
        if (!opts.dryRun) store.closeOpen(id);
        report.closed.push(id);
      }
      // promises: with whom is who said the line (the owner when it was hers or unmarked)
      for (const k of value.plans ?? []) {
        const line = chunk.find((t) => t.id === k.turn);
        const madeAt = at(k.turn);
        const when = planTime(madeAt, k.inDays, k.time);
        report.plans.push({ what: k.what, with: (line?.role === 'user' ? line.speaker_id : null) ?? opts.ownerId ?? 'owner', at: when.at, dayOnly: when.dayOnly, madeAt });
      }
      if (!opts.dryRun) store.setProgress(sessionId, progressId);
    };
    if (opts.dryRun) save();
    else store.transaction(save);
  }
  return report;
}

/**
 * Whether it is time to extract: the conversation ended (closed in the log, or quiet long enough to be a new one),
 * or enough not yet extracted piled up (extractChars; before it falls out of the conversation the model sees).
 */
export function isDue(s: SessionRow, pendingChars: number, now: number, o: { extractChars: number; sessionGapMs: number }): boolean {
  const ended = s.ended_at !== null || now - s.last_at >= o.sessionGapMs;
  return ended || pendingChars >= o.extractChars;
}

/** Extracts every conversation that is due. force: all of them, without waiting. */
export async function extractPending(
  w: MemoryWords,
  llm: LlmProvider,
  log: ConversationLog,
  store: MemoryStore,
  opts: ExtractOptions & {
    extractChars: number;
    sessionGapMs: number;
    /** In the middle of a conversation, the last topic waits for the next time. */
    holdLastTopic?: boolean;
    now?: number;
    force?: boolean;
    dryRun?: boolean;
    signal?: AbortSignal;
    onSession?: (sessionId: string, index: number, total: number) => void;
  },
): Promise<ExtractReport[]> {
  const now = opts.now ?? Date.now();
  const out: ExtractReport[] = [];
  const due = log.allSessions().filter((s) => {
    const pending = log.turnsAfter(s.id, store.progress(s.id));
    const size = pending.reduce((n, t) => n + [...t.text].length, 0);
    return pending.length > 0 && (opts.force || isDue(s, size, now, opts));
  });
  for (const [i, s] of due.entries()) {
    opts.onSession?.(s.id, i + 1, due.length);
    const ended = s.ended_at !== null || now - s.last_at >= opts.sessionGapMs;
    const r = await extractSession(w, llm, log, store, s.id, { ...opts, holdLastTopic: !!opts.holdLastTopic && !ended && !opts.force });
    if (r) out.push(r);
  }
  return out;
}
