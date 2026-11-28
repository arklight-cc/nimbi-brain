/**
 * Keeps replies from repeating and running long. In real talk the character used the same phrases in
 * almost every reply, and repeated the wording of the examples in her instructions. Writing "do not
 * reuse phrases" in the instructions alone did not reduce it, so code counts phrases used in recent
 * replies and names them in the note of every turn. Which phrases are habits, and how the note is
 * worded, come from the persona.
 */
import type { Lang } from '../lang.ts';
import type { Persona } from '../persona.ts';
import { classOf, fill } from '../text.ts';

/** How many recent replies are looked at. */
const WINDOW = 5;
/** A string at least this long found in two replies counts as a repeat. */
const MIN_SHARED = 6;
/**
 * A shorter one, down to this, counts only when it starts a clause in both (2026-11-28: "まだそんな時間なの？" and
 * "まだそんなに早い時間なの？" share five characters; at five anywhere, endings such as "いんだけど" came up too).
 */
const MIN_SHARED_START = 5;

function marks(lang: Lang) {
  const all = classOf(lang.sentences.phrase);
  return {
    /** An opening: up to the first mark, only when it is at most 4 characters ("Uh," "Hmm,"). */
    opening: new RegExp(`^([^${all.slice(1, -1)}]{1,4})${all}`),
    edges: new RegExp(`^[${all.slice(1, -1)}\\s]+|[${all.slice(1, -1)}\\s]+$`, 'g'),
    stop: new RegExp(classOf(lang.sentences.stops)),
    /** What may come right before the start of a clause. */
    before: new RegExp(`[${all.slice(1, -1)}\\s]`),
  };
}

/** Whether s starts a clause somewhere in t (at the start, or right after a mark). */
function startsClause(t: string, s: string, m: ReturnType<typeof marks>): boolean {
  for (let k = t.indexOf(s); k >= 0; k = t.indexOf(s, k + 1)) if (k === 0 || m.before.test(t[k - 1]!)) return true;
  return false;
}

/**
 * Strings found in both replies (no full stop inside; longest only): MIN_SHARED or more characters, or
 * MIN_SHARED_START or more when they start a clause in both.
 */
function shared(a: string, b: string, m: ReturnType<typeof marks>): string[] {
  const out: string[] = [];
  for (let i = 0; i + MIN_SHARED_START <= a.length; i++) {
    let len = MIN_SHARED_START;
    if (!b.includes(a.slice(i, i + len))) continue;
    while (i + len < a.length && b.includes(a.slice(i, i + len + 1))) len++;
    const s = a.slice(i, i + len).replace(m.edges, '');
    const counts = s.length >= MIN_SHARED || (s.length >= MIN_SHARED_START && startsClause(a, s, m) && startsClause(b, s, m));
    if (counts && !m.stop.test(s)) out.push(s);
    i += len - 1;
  }
  return out;
}

/** From recent replies (oldest first), finds phrases used again and again and turns them into a note. '' when none. */
export function repeatNote(replies: readonly string[], persona: Persona, lang: Lang): string {
  const r = persona.repeat;
  if (!r.note) return '';
  const m = marks(lang);
  const recent = replies
    .map((t) => t.replace(/^⟦[^⟧]*⟧\n?/, '').trim())
    .filter((t) => t && !t.startsWith(lang.notePrefix))
    .slice(-WINDOW);
  if (recent.length < 2) return '';
  const found: string[] = [];
  for (const h of r.habits) if (recent.filter((t) => t.includes(h)).length >= 2) found.push(fill(r.item, { text: h }));
  const opens = recent.map((t) => t.match(m.opening)?.[1] ?? null).filter((o): o is string => o !== null);
  for (const o of new Set(opens)) if (opens.filter((x) => x === o).length >= 2 && !r.habits.includes(o)) found.push(fill(r.opening, { text: o }));
  const long = new Set<string>();
  for (let i = 0; i < recent.length; i++)
    for (let j = i + 1; j < recent.length; j++) for (const s of shared(recent[i]!, recent[j]!, m)) long.add(s);
  // drop short ones contained in longer ones
  const longs = [...long].filter((s) => ![...long].some((o) => o !== s && o.includes(s))).slice(0, 3);
  for (const s of longs) if (!r.habits.includes(s)) found.push(fill(r.item, { text: s }));
  if (!found.length) return '';
  return fill(r.note, { found: found.join('') });
}

/**
 * Cuts at a number of sentences: counts sentence ends in text and cuts after `rest` of them.
 * full: the limit was reached (read no more).
 */
export function cutAfterSentences(text: string, rest: number, lang: Lang): { text: string; ends: number; full: boolean } {
  if (rest <= 0) return { text: '', ends: 0, full: true };
  let ends = 0;
  const re = new RegExp(`${classOf(lang.sentences.stops)}+`, 'g');
  const closers = lang.sentences.closers ? new RegExp(`^${classOf(lang.sentences.closers)}*`) : /^/;
  for (let x = re.exec(text); x; x = re.exec(text)) {
    ends++;
    if (ends === rest) {
      const end = x.index + x[0].length;
      // closing brackets stay with the sentence
      const tail = text.slice(end).match(closers)![0];
      return { text: text.slice(0, end + tail.length), ends, full: true };
    }
  }
  return { text, ends, full: false };
}
