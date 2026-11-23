import type { Lang } from '../lang.ts';
import { classOf } from '../text.ts';

/**
 * Makes text readable aloud: drops what the model wrote against instructions (headers mid-text,
 * stage directions in brackets, emoji, markdown), then applies the language pack's own rules.
 */
export function speakable(text: string, lang: Lang): string {
  let t = text
    .replace(/[⟦【\[][^⟧】\]\n]*[⟧】\]]/g, '') // a header mixed in mid-text
    .replace(/[（(][^（）()\n]{0,30}[）)]/g, '') // stage directions in brackets ("(whispering)")
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*_#`~>|]/g, '');
  for (const [pattern, to] of lang.speakable) t = t.replace(new RegExp(pattern, 'gu'), to);
  return t.replace(/[ \t]+/g, ' ').trim();
}

/**
 * Cuts streamed text into the pieces that are read aloud (sentences).
 * Sentences that are too short are joined to the next (fewer fixed synthesis waits), except the first,
 * which goes out at once however short.
 */
export class SentenceSplitter {
  private buf = '';
  private held = '';
  private first = true;
  /** The rest of a first sentence that was cut at a clause. Goes out even when short (no gap at the seam). */
  private restOfFirst = false;
  private readonly end: RegExp;
  private readonly trail: RegExp;
  private readonly growing: RegExp;
  private readonly clause: RegExp;

  /**
   * @param minChars sentences shorter than this are joined to the next (not the first)
   * @param firstClauseChars when above 0, the first sentence is also cut at a clause mark (when the clause is at least this long)
   */
  constructor(
    private readonly lang: Lang,
    private readonly minChars = 15,
    private readonly firstClauseChars = 0,
  ) {
    const s = lang.sentences;
    this.end = new RegExp(classOf(s.end + '\n'));
    this.trail = new RegExp(`[${classOf(s.trail).slice(1, -1)}\\s]`);
    this.growing = s.growing ? new RegExp(classOf(s.growing)) : /(?!)/;
    this.clause = s.clause ? new RegExp(classOf(s.clause)) : /(?!)/;
  }

  push(text: string): string[] {
    this.buf += text;
    const out: string[] = [];
    if (this.first && this.firstClauseChars > 0) this.splitFirstClause(out);
    for (;;) {
      const i = this.buf.search(this.end);
      if (i < 0) break;
      // runs of end marks ("!?", "……", "。」") are taken together
      let j = i + 1;
      while (j < this.buf.length && this.trail.test(this.buf[j]!)) j++;
      if (j === this.buf.length && this.buf[j - 1] !== '\n') {
        // more marks may still arrive; "…" especially tends to repeat
        if (this.growing.test(this.buf[j - 1]!)) break;
      }
      this.emit(this.buf.slice(0, j), out);
      this.buf = this.buf.slice(j);
    }
    return out;
  }

  /** If the first sentence's first clause is long enough, sends it out early. */
  private splitFirstClause(out: string[]): void {
    const end = this.buf.search(this.end);
    const comma = this.buf.search(this.clause);
    if (comma < 0 || (end >= 0 && end < comma)) return;
    const clause = this.buf.slice(0, comma + 1);
    if ([...speakable(clause, this.lang)].length - 1 < this.firstClauseChars) {
      // too short a clause ("Oh,"); look for the next clause mark
      const next = this.buf.slice(comma + 1).search(this.clause);
      const stop = this.buf.slice(comma + 1).search(this.end);
      if (next < 0 || (stop >= 0 && stop < next)) return;
      const j = comma + 1 + next + 1;
      if ([...speakable(this.buf.slice(0, j), this.lang)].length - 1 < this.firstClauseChars) return;
      this.emit(this.buf.slice(0, j), out);
      this.buf = this.buf.slice(j);
      this.restOfFirst = true;
      return;
    }
    this.emit(clause, out);
    this.buf = this.buf.slice(comma + 1);
    this.restOfFirst = true;
  }

  /** End of the stream. Sends out everything left. */
  flush(): string[] {
    const out: string[] = [];
    const rest = speakable(this.held + this.buf, this.lang);
    this.held = '';
    this.buf = '';
    if (rest) out.push(rest);
    return out;
  }

  private emit(raw: string, out: string[]): void {
    const s = speakable(this.held + raw, this.lang);
    if (!s) {
      this.held = '';
      return;
    }
    if (this.first || this.restOfFirst || [...s].length >= this.minChars) {
      out.push(s);
      this.held = '';
      this.first = false;
      this.restOfFirst = false;
    } else {
      this.held += raw;
    }
  }
}
