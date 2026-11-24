/**
 * The diary (2026-11-18, the owner's idea): one line a day, made from the conversation log (all of it is kept).
 * - A day starts at 4 am (a call past midnight is not split in two).
 * - Each day is made again from that day's raw conversation (adding to the old line drifts with each rewrite).
 * - Only calls that ended are written; one going on waits until it ends.
 * - The last 7 days always go with a reply; older days only when a question names their date.
 * The diary is a table of contents: details (prices, times) come from long-term memory.
 */
import type { LlmProvider } from '@arklight/nimbi-kernel';
import { textOf } from '../persona.ts';
import { fill } from '../text.ts';
import { hm, otherName, quoted, type MemoryWords, type SpeakerNames } from './extract.ts';
import type { ConversationLog, TurnRow } from './log.ts';
import type { DiaryRow, MemoryStore } from './store.ts';

export const DIARY_DAY_START_HOUR = 4;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const p2 = (n: number) => String(n).padStart(2, '0');

/** Which diary day a time belongs to ('YYYY-MM-DD', local time, from startHour to startHour the next morning). */
export function diaryDay(t: number, startHour = DIARY_DAY_START_HOUR): string {
  const d = new Date(t - startHour * HOUR);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** When a diary day starts (startHour that morning). */
export function diaryDayStart(day: string, startHour = DIARY_DAY_START_HOUR): number {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y!, m! - 1, d!, startHour).getTime();
}

/** A diary day as the language says it, with its weekday. */
export function diaryLabel(w: Pick<MemoryWords, 'lang'>, day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return fill(w.lang.date.monthDayWeekday!, { month: m!, day: d!, weekday: w.lang.date.weekdays[new Date(y!, m! - 1, d!).getDay()]! });
}

const DIARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['line'],
  properties: { line: { type: 'string' } },
} as const;

/** A day longer than this is given with each line shortened (to keep the request small). */
const MAX_SOURCE_CHARS = 24_000;

const chars = (s: string) => [...s].length;

/** What a place is called in the diary's record (the main place: the call and the owner's DMs; dm:<id>; ch:<id>). */
export function placeLabel(w: MemoryWords, place: string, main: string, names: SpeakerNames = {}): string {
  const d = w.m.diary;
  if (place === main) return d.placeMain ?? '';
  if (place.startsWith('dm:')) return fill(d.placeDm ?? '', { name: names[place.slice(3)] ?? place.slice(3) });
  if (place.startsWith('ch:')) return fill(d.placeChannel ?? '', { name: names[place] ?? place.slice(3) });
  return place;
}

/**
 * The day's record for the diary model. On a day of talk in more than one place (2026-11-25: anyone in the
 * server), each stretch in a place starts with where it was.
 */
function sourceText(w: MemoryWords, turns: TurnRow[], names: SpeakerNames = {}, where?: { placeOf: (sessionId: string) => string | null; main: string }): string {
  const placeOf = new Map<string, string>();
  for (const t of turns) if (!placeOf.has(t.session_id)) placeOf.set(t.session_id, where?.placeOf(t.session_id) ?? '');
  const several = where && w.m.diary.placeHead && new Set(placeOf.values()).size > 1;
  const lines = turns.map((t) => ({ at: hm(t.started_at), who: t.role === 'user' ? (otherName(t, names) ?? w.m.user) : w.m.character, text: t.text, place: placeOf.get(t.session_id) ?? '' }));
  const total = lines.reduce((n, l) => n + chars(l.text), 0);
  const cut = total > MAX_SOURCE_CHARS ? Math.max(30, Math.floor((MAX_SOURCE_CHARS / total) * 80)) : Infinity;
  const out: string[] = [];
  let at: string | null = null;
  for (const l of lines) {
    if (several && l.place !== at) out.push(fill(w.m.diary.placeHead!, { place: placeLabel(w, l.place, where!.main, names) }));
    at = l.place;
    out.push(`[${l.at}] ${l.who}: ${chars(l.text) > cut ? `${[...l.text].slice(0, cut).join('')}…` : l.text}`);
  }
  return out.join('\n');
}

/** Lines the diary uses (the owner's and her replies; not stop words). */
const usable = (t: TurnRow) => (t.role === 'user' && (t.kind ?? 'turn') !== 'stop_command') || t.role === 'assistant';

export type DiaryReport = { built: { day: string; text: string; chars: number }[] };

/**
 * Writes again, from that day's raw conversation, each day with lines not in the diary yet.
 * exclude: the conversations going on (written once they end); their lines go into no day.
 */
export async function buildDiary(
  w: MemoryWords,
  llm: LlmProvider,
  log: ConversationLog,
  store: MemoryStore,
  opts: { exclude?: string | null | readonly string[]; startHour?: number; signal?: AbortSignal; now?: number; names?: SpeakerNames } = {},
): Promise<DiaryReport> {
  const report: DiaryReport = { built: [] };
  const going = new Set(typeof opts.exclude === 'string' ? [opts.exclude] : (opts.exclude ?? []));
  const startHour = opts.startHour ?? DIARY_DAY_START_HOUR;
  const done = Math.max(0, ...store.diary().map((r) => r.turnsTo));
  const fresh = log.turnsSince(done).filter((t) => usable(t) && !going.has(t.session_id));
  const days = [...new Set(fresh.map((t) => diaryDay(t.started_at, startHour)))].sort();
  for (const day of days) {
    if (opts.signal?.aborted) break;
    const from = diaryDayStart(day, startHour);
    const turns = log.turnsBetween(from, from + DAY).filter((t) => usable(t) && !going.has(t.session_id));
    if (!turns.length) continue;
    const src = sourceText(w, turns, opts.names, { placeOf: (id) => log.placeOf(id), main: log.mainPlace });
    // on days someone other than the owner spoke, the rule about naming them (days with the owner alone are as before)
    const others = [...new Set(turns.map((t) => otherName(t, opts.names)).filter((n): n is string => !!n))];
    const r = await llm.json<{ line: string }>({
      system: [{ text: textOf(w.persona, 'diary'), stable: true }, ...(others.length ? [{ text: fill(w.m.diary.others, { list: quoted(w, others), name: others[0]! }), stable: true }] : [])],
      messages: [{ role: 'user', text: fill(w.m.diary.request, { day: diaryLabel(w, day), record: src }) }],
      schemaName: 'diary_line',
      schema: DIARY_SCHEMA as unknown as Record<string, unknown>,
      maxOutputTokens: 300,
      signal: opts.signal,
    });
    const line = String(r.line ?? '')
      .trim()
      .replace(/\s*\n\s*/g, ' ');
    if (!line) continue; // an empty answer is not saved; next time again
    if (opts.signal?.aborted) break;
    store.putDiary(day, line, Math.max(...turns.map((t) => t.id)), chars(src), opts.now);
    report.built.push({ day, text: line, chars: chars(src) });
  }
  return report;
}

/** Days always given (today included). */
export const DIARY_RECENT_DAYS = 7;

/** The diary block for a reply: the last recentDays days, and days a question names (older too). Empty without a diary. */
export function diaryBlock(w: MemoryWords, rows: DiaryRow[], now: number, ask = '', o: { recentDays?: number; startHour?: number } = {}): string {
  if (!rows.length) return '';
  const t = w.m.diary;
  const startHour = o.startHour ?? DIARY_DAY_START_HOUR;
  const today = diaryDay(now, startHour);
  const oldest = diaryDay(diaryDayStart(today, startHour) - ((o.recentDays ?? DIARY_RECENT_DAYS) - 1) * DAY + HOUR, startHour);
  const asked = new Set(askedDays(w, ask, now, startHour));
  // days asked about under their own heading (so "last month" does not mix with recent days or today's talk)
  const recent = rows.filter((r) => r.day >= oldest && r.day <= today && !asked.has(r.day));
  const askedRows = rows.filter((r) => asked.has(r.day));
  // "yesterday", "two days ago" written by code (the reply model miscounts: on a Thursday it said two days ago was Wednesday)
  const ago = (day: string) => {
    const n = Math.round((diaryDayStart(today, startHour) - diaryDayStart(day, startHour)) / DAY);
    return n === 0 ? t.today : n === 1 ? t.yesterday : n === 2 ? t.twoDaysAgo : fill(t.daysAgo, { n });
  };
  const line = (r: DiaryRow) => fill(t.line, { day: diaryLabel(w, r.day), ago: ago(r.day), text: r.text });
  // a day named in the question without a diary line: a day without a call (not for many days, like "last month")
  const missing = asked.size <= 3 ? [...asked].filter((d) => !rows.some((r) => r.day === d)).map((d) => fill(t.line, { day: diaryLabel(w, d), ago: ago(d), text: t.notCalled })) : [];
  const lastMonth = w.l.periods.lastMonth && new RegExp(w.l.periods.lastMonth, 'u').test(ask) ? [...asked].sort()[0] : undefined;
  const askedTitle = lastMonth ? fill(t.lastMonth, { month: Number(lastMonth.slice(5, 7)) }) : t.askedDays;
  return [
    fill(t.title, { from: diaryLabel(w, oldest) }),
    ...(recent.length ? recent.map(line) : [t.noCalls]),
    ...(asked.size ? ['', fill(t.asked, { title: askedTitle }), ...(askedRows.length || missing.length ? [...askedRows.map(line), ...missing] : [t.noCalls])] : []),
    '',
    t.rules,
  ].join('\n');
}

/** Days a question names (a date, or last month): older days than the recent ones. */
export function askedDays(w: Pick<MemoryWords, 'l'>, ask: string, now: number, startHour = DIARY_DAY_START_HOUR): string[] {
  const out: string[] = [];
  const base = new Date(diaryDayStart(diaryDay(now, startHour), startHour));
  // a date later than today is last year's
  if (w.l.askedDate)
    for (const m of ask.matchAll(new RegExp(w.l.askedDate, 'gu'))) {
      const mo = Number(m[1]);
      const d = Number(m[2]);
      let y = base.getFullYear();
      if (new Date(y, mo - 1, d).getTime() > base.getTime()) y--;
      out.push(`${y}-${p2(mo)}-${p2(d)}`);
    }
  // last month: every day of it
  if (w.l.periods.lastMonth && new RegExp(w.l.periods.lastMonth, 'u').test(ask)) {
    const y = base.getMonth() === 0 ? base.getFullYear() - 1 : base.getFullYear();
    const mo = base.getMonth() === 0 ? 12 : base.getMonth();
    const last = new Date(y, mo, 0).getDate();
    for (let d = 1; d <= last; d++) out.push(`${y}-${p2(mo)}-${p2(d)}`);
  }
  return out;
}
