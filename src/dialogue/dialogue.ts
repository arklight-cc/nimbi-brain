import type { LlmMessage, LlmProvider } from '@arklight/nimbi-kernel';
import type { Lang } from '../lang.ts';
import type { Persona } from '../persona.ts';
import { classOf, fill } from '../text.ts';
import { HeaderReader, type Header } from './header.ts';
import { personaPrompt, type PromptSettings } from './prompt.ts';
import { cutAfterSentences, repeatNote } from './repeat.ts';
import { SentenceSplitter } from './sentences.ts';

export type ReplyEvent =
  | { type: 'header'; header: Header; ms: number }
  | { type: 'sentence'; text: string; index: number; ms: number }
  | { type: 'done'; raw: string; ms: number; firstTokenMs: number };

export type DialogueSettings = PromptSettings & {
  maxOutputTokens: number;
  /** Sentences shorter than this are read together with the next (not the first). */
  minSentenceChars: number;
  /** Read the first sentence's first clause early. */
  splitFirstClause: boolean;
  /** ...only when the clause is at least this long. */
  minClauseChars: number;
  /** At most this many sentences per reply (0: no limit). */
  maxSentences: number;
  /**
   * How much conversation is passed as is (total characters of the messages). Not counted in turns:
   * messages vary in length, and her own lines and follow-ups make turns uneven.
   */
  historyChars: number;
  /**
   * When it overflows, how many characters of old messages to drop at once (cut at message boundaries;
   * 0 = only the overflow). Dropping in chunks keeps the start of the conversation unchanged until the
   * next drop, so the endpoint's prefix cache keeps working.
   */
  historyDropChars: number;
  /** Speaking first (the header's third word says how long to wait). */
  proactive: boolean;
};

export type DialogueOptions = {
  persona: Persona;
  lang: Lang;
  settings: DialogueSettings;
  now?: () => Date;
  /** Other models for replies in text and for speaking first ([llm] jobs text, initiative); otherwise the main one. */
  models?: { text?: LlmProvider | null; initiative?: LlmProvider | null; person?: (who: string) => LlmProvider | null };
};

/** One exchange. A reply cut off mid-way is kept up to where it was said. Either side may be empty (her own lines). */
export type Exchange = { user: string; assistant: string; cut: boolean; header?: Header };

/** One message of the record. Not paired into turns. */
export type Utterance =
  | { role: 'user'; text: string; id?: number }
  | { role: 'assistant'; text: string; cut: boolean; header?: Header; id?: number };

/**
 * Memory passed along with a reply.
 * earlier: in place of what dropped out of this call's window (mid-term); put at the start of the conversation.
 * memory: recalled memories (long-term); memoryAt picks where (system: after the persona; lastUser: before the latest message).
 * diary: the diary (a line per recent day); after the persona, before recalled memories (it changes little, so the cache works).
 * note: one more line for this turn's note (things code counted, like "the other person is responding little").
 * topics: topic ideas; before the latest message.
 * relation: the relationship with who is talking (closeness stage and notes); after the persona.
 */
/** secrets: words of things someone asked to keep secret from the listener; she stops herself before one. */
export type ReplyContext = { earlier?: string; memory?: string; memoryAt?: 'system' | 'lastUser'; diary?: string; note?: string; topics?: string; relation?: string; secrets?: string[] };

/** Where a secret word starts in a sentence (the earliest), or -1. */
export function secretAt(text: string, secrets: readonly string[]): number {
  let at = -1;
  for (const k of secrets) {
    const i = k ? text.indexOf(k) : -1;
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  return at;
}

/** Whose turn it is when she speaks first. */
export type Proactive = boolean | 'silence' | 'greet' | 'arrive' | 'dm' | 'more' | 'ask';

const chars = (s: string) => [...s].length;

/**
 * Marks for people other than the owner: "[Name]hello". A line without one is the owner's.
 * When she talks with the owner only, nothing is marked, so the conversation looks as before.
 */
export function speakers(lang: Lang) {
  const { open, close } = lang.speaker;
  const re = new RegExp(`^${classOf(open)}([^${classOf(close).slice(1, -1)}\\n]+)${classOf(close)}`);
  return {
    line: (name: string, text: string) => `${open}${name}${close}${text}`,
    /** Who spoke, from the mark (undefined without one). */
    of: (text: string) => text.match(re)?.[1],
    /** The text without the marks. */
    strip: (text: string) => text.split('\n').map((l) => l.replace(re, '')).join('\n'),
  };
}

/** Whether time or dates seem to matter (then the current time is noted). Looks at what was said and at recalled memories. */
export const mentionsTime = (text: string, lang: Lang) => new RegExp(lang.time, 'u').test(text);

/** The current date and time in the language's words, by the PC's clock. */
export function describeNow(now: Date, lang: Lang): string {
  return fill(lang.date.format, {
    month: now.getMonth() + 1,
    day: now.getDate(),
    weekday: lang.date.weekdays[now.getDay()]!,
    hour: now.getHours(),
    minute: String(now.getMinutes()).padStart(2, '0'),
  });
}

/** How long ago, in the language's words (empty when the pack has none). */
export function describeAgo(ms: number, lang: Lang): string {
  const d = lang.date;
  const min = Math.floor(ms / 60_000);
  if (min < 5) return d.justNow ?? '';
  if (min < 60) return d.minutesAgo ? fill(d.minutesAgo, { n: min }) : '';
  const h = Math.floor(min / 60);
  if (h < 48) return d.hoursAgo ? fill(d.hoursAgo, { n: h }) : '';
  return d.daysAgo ? fill(d.daysAgo, { n: Math.floor(h / 24) }) : '';
}

/**
 * The conversation. Takes what was heard and streams the reply sentence by sentence. Only the caller
 * (playback) knows what was actually said, so the record comes back through record().
 */
export class Dialogue {
  private history: Utterance[] = [];
  /** The secret word her last reply was stopped before ("Filtered."), to tell her with the next one. */
  private slipped = '';
  private size = 0;
  private readonly system: string;
  private readonly speaker: ReturnType<typeof speakers>;
  /** join or bye written at the end of the speech instead of in the header. */
  private readonly actTail: RegExp;

  constructor(
    private readonly llm: LlmProvider,
    private readonly o: DialogueOptions,
  ) {
    this.system = personaPrompt(o.persona, o.settings, { proactive: o.settings.proactive });
    this.speaker = speakers(o.lang);
    const acts = o.persona.header.acts;
    this.actTail = acts.length ? new RegExp(`\\s*\\b(${acts.join('|')})\\b[\\s${classOf(o.lang.sentences.stops).slice(1, -1)}]*$`, 'i') : /(?!)/;
  }

  /** The messages passed now (oldest first). */
  get lines(): readonly Utterance[] {
    return this.history;
  }

  /** Total characters of the messages passed now. */
  get historySize(): number {
    return this.size;
  }

  /**
   * Makes a reply, in sentences. Stopping the signal ends it quietly.
   * proactive: her turn to speak first (userText may be empty). true / 'silence': the other person is quiet.
   * 'greet': they just joined the call. 'arrive': she was called and just joined. 'dm': they are away; whether to send a DM.
   * who: whom she answers ('owner', a person's id, 'others' for several at once); their own model, when set, wins.
   * via: aloud (the default) or in text; with proactive it picks the model for speaking first, else text's or the main one.
   */
  async *reply(
    userText: string,
    opts: { signal?: AbortSignal; context?: ReplyContext; proactive?: Proactive; via?: 'voice' | 'text'; who?: string } = {},
  ): AsyncGenerator<ReplyEvent> {
    const own = opts.who ? this.o.models?.person?.(opts.who) : null;
    const llm = own ?? (opts.proactive ? this.o.models?.initiative : opts.via === 'text' ? this.o.models?.text : null) ?? this.llm;
    const t0 = performance.now();
    const ms = () => performance.now() - t0;
    const { persona, lang } = this.o;
    const s = this.o.settings;
    const header = new HeaderReader(persona.header);
    const splitter = new SentenceSplitter(lang, s.minSentenceChars, s.splitFirstClause ? s.minClauseChars : 0);
    let raw = '';
    let firstTokenMs = 0;
    let index = 0;
    // The sentence limit: past it nothing is read aloud (the rest is still read, to catch a misplaced act)
    let ends = 0;
    let full = false;
    let rest = '';
    // The model sometimes writes join or bye at the end of the speech instead of in the header (it read
    // "good night. bye" aloud and did not leave the call). Take it off and treat it as written in the header.
    let head: Header | undefined;
    let act: string | undefined;
    const takeAct = (t: string): string => {
      const m = t.match(this.actTail);
      if (!m) return t;
      act = m[1]!.toLowerCase();
      return t.slice(0, m.index).trimEnd();
    };
    // a secret about to slip out: cut before it, catch herself, and say no more (2026-11-25, the owner's idea)
    const secrets = opts.context?.secrets ?? [];
    const slip = persona.dialogue.slip;
    const self = this;
    const sentences = function* (texts: string[]) {
      for (const raw of texts) {
        if (full) {
          rest += raw;
          continue;
        }
        const t = takeAct(raw);
        const hit = secrets.length && slip ? secretAt(t, secrets) : -1;
        if (hit >= 0) {
          full = true;
          self.slipped = secrets.find((k) => k && t.indexOf(k) === hit) ?? '';
          yield { type: 'sentence' as const, text: `${t.slice(0, hit).trimEnd()}${slip}`, index: index++, ms: ms() };
          continue;
        }
        const c = s.maxSentences ? cutAfterSentences(t, s.maxSentences - ends, lang) : { text: t, ends: 0, full: false };
        ends += c.ends;
        full = c.full;
        if (full) rest += t.slice(c.text.length);
        if (c.text) yield { type: 'sentence' as const, text: c.text, index: index++, ms: ms() };
      }
    };
    const lateAct = function* () {
      if (full) takeAct(rest.trim());
      if (act && head && head.act !== act) yield { type: 'header' as const, header: { ...head, act }, ms: ms() };
    };

    for await (const chunk of llm.stream({
      system: [
        { text: this.system, stable: true },
        ...(opts.context?.relation ? [{ text: opts.context.relation, stable: true }] : []),
        ...(opts.context?.diary ? [{ text: opts.context.diary, stable: true }] : []),
        ...(opts.context?.memory && opts.context.memoryAt === 'system' ? [{ text: opts.context.memory, stable: false }] : []),
      ],
      messages: this.messages(userText, opts.context, opts.proactive),
      maxOutputTokens: s.maxOutputTokens,
      signal: opts.signal,
    })) {
      if (!firstTokenMs) firstTokenMs = ms();
      raw += chunk;
      const r = header.push(chunk);
      if (r.header) {
        head = r.header;
        yield { type: 'header', header: r.header, ms: ms() };
      }
      if (r.text) yield* sentences(splitter.push(r.text));
    }
    if (opts.signal?.aborted) return;
    const r = header.end();
    if (r.header) {
      head = r.header;
      yield { type: 'header', header: r.header, ms: ms() };
    }
    if (r.text) yield* sentences(splitter.push(r.text));
    yield* sentences(splitter.flush());
    yield* lateAct();
    yield { type: 'done', raw, ms: ms(), firstTokenMs };
  }

  /**
   * So the first reply after startup is not slow: one short call with the same persona prompt.
   * It opens the connection and, where the endpoint has a prefix cache, puts the persona in it.
   */
  async warmup(): Promise<void> {
    for await (const _ of this.llm.stream({
      system: [{ text: this.system, stable: true }],
      messages: [{ role: 'user', text: this.o.persona.dialogue.warmup }],
      maxOutputTokens: 1,
    })) void _;
  }

  /** Records one exchange. assistant is what was actually said aloud. An empty side is not recorded. */
  record(e: Exchange, ids: { user?: number; assistant?: number } = {}): void {
    if (e.user.trim()) this.push({ role: 'user', text: e.user, id: ids.user });
    // Being cut off before saying anything, and choosing to stay silent, are kept too (so the next reply knows)
    if (e.header?.move === 'silent' && !e.assistant.trim()) this.push({ role: 'assistant', text: this.o.persona.dialogue.silent, cut: false, header: e.header, id: ids.assistant });
    else if (e.assistant.trim() || e.cut) this.push({ role: 'assistant', text: e.assistant, cut: e.cut, header: e.header, id: ids.assistant });
  }

  /** Records one message (her own lines and follow-ups too). */
  push(u: Utterance): void {
    this.history.push(u);
    this.size += chars(u.text);
    this.trim();
  }

  /**
   * Over the limit, drops old messages, at least historyDropChars (at message boundaries), and never
   * leaves one of hers first (the conversation starts with the other person).
   */
  private trim(): void {
    const s = this.o.settings;
    if (this.size <= s.historyChars) return;
    const target = this.size - Math.max(this.size - s.historyChars, s.historyDropChars);
    while (this.history.length > 1 && (this.size > target || this.history[0]!.role === 'assistant')) {
      this.size -= chars(this.history.shift()!.text);
    }
  }

  clear(): void {
    this.history = [];
    this.size = 0;
  }

  private messages(userText: string, ctx: ReplyContext = {}, proactive: Proactive = false): LlmMessage[] {
    const d = this.o.persona.dialogue;
    const lang = this.o.lang;
    const out: LlmMessage[] = [];
    // mid-term: where the dropped messages were (the start); joined with the next user message
    if (ctx.earlier) out.push({ role: 'user', text: ctx.earlier });
    // follow-ups by the same side are joined (the endpoint gets user and assistant in turn)
    for (const u of this.history) {
      const text = u.role === 'user' ? u.text : this.said(u);
      const last = out.at(-1);
      if (last?.role === u.role) last.text += `\n${u.role === 'assistant' ? text.replace(/^⟦[^⟧]*⟧\n/, '') : text}`;
      else out.push({ role: u.role, text });
    }
    // when the conversation starts with her own line, put the other person's silence first
    if (out[0]?.role === 'assistant') out.unshift({ role: 'user', text: d.noUser });
    // when the last message is the other person's, join it with this one
    if (out.at(-1)?.role === 'user') {
      const prev = out.pop()!;
      userText = `${prev.text}\n${userText}`;
    }
    const now = (this.o.now ?? (() => new Date()))();
    // the time only where it matters (written every time, she mixed it into unrelated talk)
    const when = proactive || mentionsTime(userText, lang) || mentionsTime(ctx.memory ?? '', lang) ? fill(d.now, { now: describeNow(now, lang) }) : '';
    // long-term: right before the latest message (the start stays the same, so the cache works)
    const memory = ctx.memory && ctx.memoryAt !== 'system' ? `${ctx.memory}\n\n` : '';
    const topics = ctx.topics ? `${ctx.topics}\n\n` : '';
    const body = userText ? `${userText}\n\n` : '';
    const turnNote =
      proactive === 'greet' ? d.turnGreet : proactive === 'arrive' ? d.turnArrive : proactive === 'dm' ? d.turnDm : proactive === 'more' ? d.turnMore : proactive === 'ask' ? d.turnAsk : proactive ? d.turnSilence : '';
    // phrases used again and again in recent replies (counted by code)
    const repeat = repeatNote(this.history.filter((u) => u.role === 'assistant').map((u) => u.text), this.o.persona, lang);
    // her last reply was stopped at a secret: she is told, once (how she takes it is hers; 2026-11-25, the owner)
    const filtered = this.slipped && d.slipNote ? fill(d.slipNote, { word: this.slipped }) : '';
    this.slipped = '';
    const note = fill(d.note, { note: `${when}${this.whoNote(out, userText)}${filtered}${ctx.note ?? ''}${turnNote}${repeat}` });
    out.push({ role: 'user', text: `${memory}${topics}${body}${note}` });
    return out;
  }

  /**
   * Only when someone other than the owner spoke, says who is talking (in a trial run she mistook
   * another speaker's lines for the owner's, and called them by the owner's name).
   */
  private whoNote(out: LlmMessage[], userText: string): string {
    const d = this.o.persona.dialogue;
    const owner = this.o.settings.userName || d.ownerUnknown;
    const all = [...out.filter((m) => m.role === 'user').map((m) => m.text), userText].join('\n').split('\n');
    if (!all.some((l) => this.speaker.of(l))) return '';
    const cur = this.speaker.of(userText.split('\n').at(-1) ?? '');
    const now = cur ? fill(d.whoOther, { cur, owner }) : fill(d.whoOwner, { owner });
    return fill(d.whoRule, { owner, now });
  }

  /** One of her messages, as passed to the model. */
  private said(u: Extract<Utterance, { role: 'assistant' }>): string {
    const d = this.o.persona.dialogue;
    // a cut-off reply shows where it was cut (so the model may say it again or listen)
    const said = u.text || d.nothingSaid;
    const body = u.cut ? fill(d.cut, { said }) : said;
    // the header is kept too (without headers in past replies, small models stop writing them)
    const h = u.header ?? { move: this.o.persona.header.defaultMove, mood: this.o.persona.header.defaultMood };
    // and the wait (without it in past headers, small models stop writing it)
    const wait = 'wait' in h && h.wait ? ` ${h.wait}` : '';
    return `⟦${h.move} ${h.mood}${wait}⟧\n${body}`;
  }
}
