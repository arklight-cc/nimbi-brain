/**
 * Reading what the owner said while she talks: stop words, backchannels, laughter. The words come from the
 * language pack ([heard]); this is only the matching.
 */
import type { Lang } from '../lang.ts';

export type HeardLang = NonNullable<Lang['heard']>;

export type StopMatch =
  | { kind: 'none' }
  /** A stop word, said as a command. rest: what followed it. insist: "I said wait". */
  | { kind: 'command'; word: string; rest: string; insist: boolean }
  /** A stop word only quoted ("I said 'wait', right"). */
  | { kind: 'quote'; word: string };

const never = /(?!)/;
const re = (s: string | undefined, flags = 'u') => (s ? new RegExp(s, flags) : never);

/** The compiled words of one language. */
export class Words {
  private readonly strip: RegExp;
  private readonly stopWords: string[];
  private readonly lead: RegExp;
  private readonly tail: RegExp;
  private readonly emphasis: RegExp;
  private readonly insist: RegExp;
  private readonly quote: RegExp;
  private readonly backchannel: RegExp;
  private readonly filler: RegExp;
  private readonly laughter: RegExp;
  readonly trailingOff: string[];

  constructor(private readonly h: HeardLang) {
    this.strip = new RegExp(h.strip, 'gu');
    this.stopWords = [...h.stopWords].sort((a, b) => b.length - a.length);
    this.lead = re(h.stopLead);
    this.tail = re(h.stopTail);
    this.emphasis = re(h.stopEmphasis);
    this.insist = re(h.stopInsist);
    this.quote = re(h.stopQuote);
    this.backchannel = new RegExp(`^(?:${h.backchannels.join('|')})$`, 'u');
    this.filler = re(h.filler);
    this.laughter = re(h.laughter, 'iu');
    this.trailingOff = h.trailingOff;
  }

  /** Evens text out for matching: NFKC, lower case, (katakana as hiragana), marks and spaces removed. */
  normalize(text: string): string {
    let t = text.normalize('NFKC').toLowerCase();
    if (this.h.kanaToHiragana) t = t.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
    return t.replace(this.strip, '');
  }

  matchStopWord(text: string): StopMatch {
    const n = this.normalize(text).replace(this.lead, '');
    const word = this.stopWords.find((w) => n.startsWith(w));
    if (!word) return { kind: 'none' };
    let rest = n.slice(word.length);
    if (this.insist.test(rest)) return { kind: 'command', word, rest: '', insist: true };
    // "wait!", "wait, please" stay commands: drop the ending, unless what follows is a quote
    const tail = this.tail.exec(rest);
    if (tail && !this.quote.test(rest.replace(this.emphasis, ''))) rest = rest.slice(tail[0].length);
    if (this.quote.test(rest)) return { kind: 'quote', word };
    return { kind: 'command', word, rest, insist: false };
  }

  /** Only a backchannel or laughter. */
  isBackchannel(text: string): boolean {
    return this.backchannel.test(this.normalize(text));
  }

  /** Characters with content (0 for a backchannel). */
  contentChars(text: string): number {
    const n = this.normalize(text);
    return this.backchannel.test(n) ? 0 : [...n].length;
  }

  /** Not a word: one short sound, often breath or noise. */
  isFiller(text: string): boolean {
    return this.filler.test(this.normalize(text));
  }

  /** Laughter only, written out. */
  isLaughter(text: string): boolean {
    return this.laughter.test(text);
  }
}
