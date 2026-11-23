import type { Persona } from '../persona.ts';

/**
 * The reply header: a bracketed line the model writes before speaking, e.g. "⟦tease smug normal⟧".
 * Which words it may hold comes from the persona (persona.header); code only reads them.
 *   move: delivery of the line (performance for speech synthesis and expression)
 *   mood: the feeling she is acting
 *   wait: how long until she speaks first, the next time the other person goes quiet (optional)
 *   act:  joining or leaving a call (optional; only when the code asked)
 *   emoji: a reaction to put on the other person's message, in text chats (optional)
 */
export type Header = { move: string; mood: string; found: boolean; wait?: string; act?: string; emoji?: string };
export type HeaderVocab = Persona['header'];

/** Looks like an emoji (a reaction). */
const EMOJI = /\p{Extended_Pictographic}/u;

export const defaultHeader = (v: HeaderVocab): Header => ({ move: v.defaultMove, mood: v.defaultMood, found: false });

const OPEN = /^[⟦\[【〔]/;
/**
 * Even with thinking switched off, some models leak only the marker of their thinking into the text
 * (Gemma 4's "thought" and similar). Such lines at the start are dropped.
 */
const LEAK_LINE = /^(?:thought|thinking|think|analysis|reasoning)[^\S\n]*\n/i;
const LEAK_BLOCK = /^<(think|thinking|thought)>[\s\S]*?<\/\1>\s*/i;
const LEAK_PREFIX = /^(?:t|th|tho|thou|thoug|though|thought|thi|thin|think|thinki|thinkin|thinking|<|<t\S*)$/i;
const BRACKET = /^\s*[⟦\[【〔]([^⟧\]】〕\n]*)[⟧\]】〕][^\S\n]*\n?/;

/**
 * Reads what is inside the header. Either the short form ("tease smug") or the named form
 * ("move=tease; mood=smug"). Unknown values fall back to the defaults.
 */
export function parseHeaderBody(body: string, v: HeaderVocab): Header {
  const h: Header = { ...defaultHeader(v), found: true };
  for (const part of body.split(/[;；,、\s/]+/)) {
    const w = part.trim().toLowerCase();
    if (!/[=＝:：]/.test(w)) {
      if (v.moves.includes(w)) h.move = w;
      else if (v.moods.includes(w)) h.mood = w;
      else if (v.waits.includes(w)) h.wait = w;
      else if (v.acts.includes(w)) h.act = w;
      else if (EMOJI.test(part)) h.emoji ??= part.trim();
      continue;
    }
    const [k, val] = part.split(/[=＝:：]/).map((x) => x?.trim().toLowerCase());
    if (k === 'move' && v.moves.includes(val ?? '')) h.move = val!;
    if (k === 'mood' && v.moods.includes(val ?? '')) h.mood = val!;
    if (k === 'wait' && v.waits.includes(val ?? '')) h.wait = val!;
    if (k === 'act' && v.acts.includes(val ?? '')) h.act = val!;
    if ((k === 'emoji' || k === 'react') && EMOJI.test(part)) h.emoji ??= part.split(/[=＝:：]/)[1]?.trim();
  }
  return h;
}

/**
 * Cuts the header off the start of streamed text. Nothing is let through as speech until the header
 * is settled (so the header is never read aloud). Small models sometimes forget the header; then the
 * text passes as speech.
 */
export class HeaderReader {
  private buf = '';
  private decided: Header | null = null;

  constructor(private readonly vocab: HeaderVocab) {}

  /** Adds a fragment. Once the header is settled, returns the speech that follows it. */
  push(text: string): { header: Header | null; text: string } {
    if (this.decided) return { header: null, text };
    this.buf += text;
    this.stripLeak();
    const head = this.buf.trimStart();
    if (head === '') return { header: null, text: '' };
    // may be a leaked thinking marker still being written; wait for more
    if (LEAK_PREFIX.test(head) || /^<(think|thinking|thought)>/i.test(head)) return { header: null, text: '' };
    if (!OPEN.test(head)) return this.decide(defaultHeader(this.vocab), this.buf);
    const m = BRACKET.exec(head);
    if (m) return this.decide(parseHeaderBody(m[1] ?? '', this.vocab), head.slice(m[0].length));
    // no closing bracket for a long time, or a line break came: it was not a header
    if (head.length > 80 || head.includes('\n')) return this.decide(defaultHeader(this.vocab), this.buf);
    return { header: null, text: '' };
  }

  /** End of the stream. Returns what was held. */
  end(): { header: Header | null; text: string } {
    if (this.decided) return { header: null, text: '' };
    this.buf += '\n';
    this.stripLeak();
    this.buf = this.buf.replace(/\n$/, '');
    const head = this.buf.trimStart();
    const m = BRACKET.exec(head + '\n');
    if (m && OPEN.test(head)) return this.decide(parseHeaderBody(m[1] ?? '', this.vocab), head.slice(m[0].length));
    return this.decide(defaultHeader(this.vocab), this.buf);
  }

  private stripLeak(): void {
    for (;;) {
      const head = this.buf.trimStart();
      const m = LEAK_LINE.exec(head) ?? LEAK_BLOCK.exec(head);
      if (!m) return;
      this.buf = head.slice(m[0].length);
    }
  }

  private decide(h: Header, rest: string) {
    this.decided = h;
    return { header: h, text: rest.replace(/^\s*\n/, '') };
  }
}
