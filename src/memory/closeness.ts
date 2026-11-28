/**
 * Closeness (2026-11-19, decided with the owner).
 * - Not by time: by what happens in calls (they shared a worry, laughed together, a promise was kept, ...).
 * - After each call a model looks back once (closer, the same, or cooler, why, and a note on the relationship);
 *   code moves the score.
 * - It goes down more slowly than up, and drifts down a little after a long time without talking.
 * - Each stage (the persona's) says how she talks, given with the reply. At first she is a little stiff, and even
 *   a sharp-tongued character is not rude.
 */
import type { LlmProvider } from '@arklight/nimbi-kernel';
import { textOf } from '../persona.ts';
import { fill } from '../text.ts';
import { hm, type MemoryWords } from './extract.ts';
import type { ConversationLog, TurnRow } from './log.ts';
import type { MemoryStore, RelationRow } from './store.ts';

export type Stage = { name: string; min: number; rule: string };

/** The stage for a score (the closest whose min it reaches; the first when none). */
export const stageOf = (stages: Stage[], score: number): Stage => [...stages].reverse().find((s) => score >= s.min) ?? stages[0]!;
/** Its place in the list (0: the most distant). */
export const stageIndexOf = (stages: Stage[], score: number): number => stages.indexOf(stageOf(stages, score));

/** How far one look back moves the score. Down less than up. strength is 1 (a little) or 2 (clearly). */
export const CLOSENESS_STEP = { up: [3, 6], down: [2, 4] } as const;
/** After this many days without talking, a little down for the time (days). */
const QUIET_DAYS = 14;
const DAY = 86_400_000;
/** The longest view of a person (2026-11-25, the owner: 150 characters). */
export const PROFILE_CHARS = 150;
/** Below this, a feeling left from the last call is gone. */
export const LINGER_GONE = 0.15;
/** From this up, it is still strong (the persona's strong line; below it the weak one). */
export const LINGER_STRONG = 0.5;

/**
 * A feeling left from the last call (2026-11-28, the owner): how strong it is now. It halves every halfLifeHours
 * from the end of that call (24 h: a strong one, 1, stays about three days; a light one, 0.4, about one).
 */
export function lingerNow(row: Pick<RelationRow, 'linger' | 'lingerStrength' | 'lastAt'> | undefined, now: number, halfLifeHours: number): number {
  if (!row?.linger || !row.lingerStrength || row.lastAt === null) return 0;
  const hours = Math.max(0, now - row.lastAt) / 3_600_000;
  const v = row.lingerStrength * 0.5 ** (hours / halfLifeHours);
  return v >= LINGER_GONE ? v : 0;
}

/**
 * The relationship block for a reply. Someone not looked back on yet is at the first stage.
 * name: what she calls them (for the owner, the persona setting userName).
 */
export function closenessBlock(w: MemoryWords, row: RelationRow | undefined, name: string, o: { firstMeeting?: boolean; daysSinceLast?: number; now?: number } = {}): string {
  const c = w.m.closeness;
  const st = stageOf(c.stages, row?.score ?? 0);
  const left = lingerNow(row, o.now ?? Date.now(), c.lingerHalfLifeHours);
  const linger = left > 0 && row ? fill(left >= LINGER_STRONG ? c.lingerStrong : c.lingerWeak, { linger: row.linger }) : '';
  // someone with no memory at all is met for the first time (2026-11-19, the owner); otherwise how many days it has been
  const met = o.firstMeeting ? [c.firstMeeting] : o.daysSinceLast !== undefined && o.daysSinceLast >= 1 ? [fill(c.daysSince, { days: Math.round(o.daysSinceLast) })] : [];
  return [
    fill(c.title, { name: name || c.nameUnknown, stage: st.name }),
    name ? fill(c.partner, { name }) : c.partnerUnknown,
    `- ${st.rule}`,
    ...met,
    ...(row?.note ? [fill(c.note, { note: row.note })] : []),
    ...(row?.profile && c.profile ? [fill(c.profile, { name: name || c.nameUnknown, profile: row.profile })] : []),
    ...(linger ? [linger] : []),
    c.priority,
  ].join('\n');
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['change', 'strength', 'reason', 'note', 'profile', 'linger', 'lingerStrength'],
  properties: {
    change: { type: 'string', enum: ['closer', 'same', 'cooler'] },
    strength: { type: 'integer', enum: [1, 2] },
    reason: { type: 'string' },
    note: { type: 'string' },
    profile: { type: 'string' },
    linger: { type: 'string' },
    lingerStrength: { type: 'number' },
  },
} as const;

/** How much of a call is read (characters); a long call has its lines shortened. */
const MAX_CHARS = 16_000;

export type ClosenessReport = {
  personId: string;
  sessionId: string;
  change: string;
  delta: number;
  before: number;
  score: number;
  stage: string;
  note: string;
  reason: string;
  /** The feeling that stays after this call ('' none) and how strong (0 to 1). */
  linger: string;
  lingerStrength: number;
};

/**
 * Looks back on an ended call, about one person (only calls not looked back on yet). Not when they said too little (null).
 * personId: the speaker id in the log. Lines without one (old records) are the owner's (ownerId).
 */
export async function assessCloseness(
  w: MemoryWords,
  llm: LlmProvider,
  log: ConversationLog,
  store: MemoryStore,
  o: { sessionId: string; personId: string; personName: string; ownerId: string; character?: string; now?: number; signal?: AbortSignal; minChars?: number },
): Promise<ClosenessReport | null> {
  const c = w.m.closeness;
  if (store.relationAssessed(o.personId, o.sessionId)) return null;
  const turns = log.turnsAfter(o.sessionId, 0).filter((t) => t.role === 'assistant' || (t.role === 'user' && (t.speaker_id ?? o.ownerId) === o.personId));
  const said = turns.filter((t) => t.role === 'user').reduce((n, t) => n + [...t.text].length, 0);
  if (said < (o.minChars ?? 60)) return null;
  const total = turns.reduce((n, t) => n + [...t.text].length, 0);
  const cut = total > MAX_CHARS ? Math.max(30, Math.floor((MAX_CHARS / total) * 80)) : Infinity;
  const line = (t: TurnRow) => {
    const text = [...t.text].length > cut ? `${[...t.text].slice(0, cut).join('')}…` : t.text;
    return `[${hm(t.started_at)}] ${t.role === 'user' ? o.personName || w.m.user : w.m.character}: ${text}`;
  };
  const row = store.relationship(o.personId);
  const before = row?.score ?? 0;
  // what is left of the feeling from the call before, so the model can rewrite it (made up, or gone)
  const leftBefore = lingerNow(row, turns[0]?.started_at ?? o.now ?? Date.now(), c.lingerHalfLifeHours);
  const lingerBefore = leftBefore > 0 && row ? `${row.linger}（${leftBefore >= LINGER_STRONG ? c.lingerStrongMark : c.lingerWeakMark}）` : c.lingerNone || c.noNote;
  const r = await llm.json<{ change: string; strength: number; reason: string; note: string; profile?: string; linger?: string; lingerStrength?: number }>({
    system: [{ text: textOf(w.persona, 'closeness'), stable: true }, ...(o.character ? [{ text: o.character, stable: true }] : [])],
    messages: [
      {
        role: 'user',
        text: fill(c.request, { stage: stageOf(c.stages, before).name, note: row?.note || c.noNote, profile: row?.profile || c.noProfile || c.noNote, linger: lingerBefore, name: o.personName || w.m.user, record: turns.map(line).join('\n') }),
      },
    ],
    schemaName: 'relation_change',
    schema: SCHEMA as unknown as Record<string, unknown>,
    maxOutputTokens: 400,
    signal: o.signal,
  });
  const change = ['closer', 'same', 'cooler'].includes(r.change) ? r.change : 'same';
  const strength = r.strength === 2 ? 2 : 1;
  // a long time without talking: a little down for it (at most the larger down step in one look back)
  const at = turns.at(-1)?.started_at ?? o.now ?? Date.now();
  const quietDays = row?.lastAt ? (at - row.lastAt) / DAY : 0;
  const quiet = quietDays > QUIET_DAYS ? Math.min(CLOSENESS_STEP.down[1], Math.floor((quietDays - QUIET_DAYS) / QUIET_DAYS) + 1) : 0;
  const step = change === 'closer' ? CLOSENESS_STEP.up[strength - 1]! : change === 'cooler' ? -CLOSENESS_STEP.down[strength - 1]! : 0;
  const score = Math.min(100, Math.max(0, before + step - quiet));
  const note =
    String(r.note ?? '')
      .trim()
      .replace(/\s*\n\s*/g, ' ')
      .slice(0, 120) ||
    row?.note ||
    '';
  // who they are in her eyes: at most PROFILE_CHARS (kept as it was when the answer has none)
  const profile = [...String(r.profile ?? '').trim()].slice(0, PROFILE_CHARS).join('') || row?.profile || '';
  const reason = String(r.reason ?? '')
    .trim()
    .slice(0, 200);
  // the feeling that stays after this call (empty: nothing stays; the old one is replaced, made up or gone)
  const said2 = [...String(r.linger ?? '').trim().replace(/\s*\n\s*/g, ' ')].slice(0, 80).join('');
  const ls = Number(r.lingerStrength);
  const lingerStrength = said2 && Number.isFinite(ls) ? Math.round(Math.min(1, Math.max(0, ls)) * 100) / 100 : 0;
  const linger = lingerStrength ? said2 : '';
  if (!store.putRelationship(o.personId, { sessionId: o.sessionId, change, delta: score - before, score, reason, note, profile, linger, lingerStrength, lastAt: at }, o.now)) return null;
  return { personId: o.personId, sessionId: o.sessionId, change, delta: score - before, before, score, stage: stageOf(c.stages, score).name, note, reason, linger, lingerStrength };
}

/**
 * Looks back on ended calls not looked back on yet, per person who spoke (the newest limit calls).
 * names: speaker id -> name. Anyone not in it (and old lines without an id) is the owner (ownerId).
 */
export async function assessPendingCloseness(
  w: MemoryWords,
  llm: LlmProvider,
  log: ConversationLog,
  store: MemoryStore,
  o: { ownerId: string; ownerName: string; names?: Record<string, string>; character?: string; exclude?: string | null; limit?: number; signal?: AbortSignal; now?: number },
): Promise<ClosenessReport[]> {
  const out: ClosenessReport[] = [];
  const sessions = log
    .allSessions()
    .filter((s) => s.ended_at !== null && s.id !== o.exclude)
    .sort((a, b) => a.started_at - b.started_at)
    .slice(-(o.limit ?? 10));
  for (const s of sessions) {
    if (o.signal?.aborted) break;
    const people = new Set(
      log
        .turnsAfter(s.id, 0)
        .filter((t) => t.role === 'user')
        .map((t) => t.speaker_id ?? o.ownerId),
    );
    for (const p of people) {
      const name = p === o.ownerId ? o.ownerName : (o.names?.[p] ?? p);
      const r = await assessCloseness(w, llm, log, store, { sessionId: s.id, personId: p, personName: name, ownerId: o.ownerId, character: o.character, signal: o.signal, now: o.now });
      if (r) out.push(r);
    }
  }
  return out;
}
