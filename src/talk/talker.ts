import type { SpeechService, SpeechTake, TtsStyle } from '@arklight/nimbi-kernel';
import type { Dialogue, ReplyContext } from '../dialogue/dialogue.ts';
import type { Header } from '../dialogue/header.ts';

/** Speaking first. silence: the owner has been quiet. greet: they just joined. arrive: she was called in. */
export type ProactiveKind = 'silence' | 'greet' | 'arrive';

type Sentence = { text: string };
type Turn = {
  user: string;
  proactive?: ProactiveKind;
  ac: AbortController;
  take: SpeechTake;
  header: Header | undefined;
  sentences: Sentence[];
  /** Every sentence of the reply has arrived. */
  llmDone: boolean;
  t0: number;
  /** Things not to show or do until the reply is sure to be said (an early reply). */
  deferred: (() => void)[];
  /** When the end of what the owner said was decided (t0 unless the reply was early). */
  heardAt: number;
  /** Decided, but the owner is talking, so it waits unheard. */
  waiting: boolean;
  /** Shown when the first sound plays (a reply dropped unheard must not look said). */
  onFirstAudio: (() => void)[];
  /** It was made early (before the end was decided). */
  early: boolean;
  /** When the owner's voice ended and when the end was decided (performance.now(); for the timing line). */
  timing?: HeardTiming;
  /** performance.now() when the first sentence's text was ready. */
  firstSentenceAt?: number;
};

/** A sentence with something to read aloud (a letter or a digit, in any language); one of only marks is a pause. */
const CONTENT = /[\p{L}\p{N}]/u;
/** Marks before the first letter; "…" (or "‥") at the very end, after any other mark. */
const LEAD = /^[^\p{L}\p{N}]+/u;
const TRAIL = /[…‥]+$/u;
const TRAILING_OFF = /[…‥]/u;

/** When the owner's voice ended, and when the end of the utterance was decided. */
export type HeardTiming = { voiceEndedAt?: number; stopAt?: number };

export type TalkerDeps = {
  dialogue: Dialogue;
  speech: SpeechService;
  log: (msg: string) => void;
  /** Said when no reply could be made. */
  fallbackLine: string;
  /** The delivery of a sentence by its move (persona). */
  styleOf: (text: string, move: string) => Partial<TtsStyle> | undefined;
  /** The feeling she acts, from the reply header. */
  onFeeling?: (mood: string) => void;
  /** Sentences synthesized at a time. */
  lookahead?: number;
  /**
   * Whether she may start talking now. False when the owner is already talking again and she is not in the
   * mood to talk over them; the reply then waits unheard (resume() when they finish, or a new reply).
   */
  canStart?: () => boolean;
  /** She said the reply (as far as she got). Returns the id it was logged under. */
  onSpoken?: (e: { text: string; interrupted: boolean; header?: Header; startedAt: number; endedAt: number }) => number | void;
  /** What goes with a reply (memory and notes). Failing means a reply without it. */
  context?: (userText: string) => Promise<ReplyContext | undefined>;
  /** The log id of what the owner said (the oldest, when several were merged). Forgotten once taken. */
  takeUserId?: () => number | undefined;
  /** What goes with speaking first (topics and so on). */
  proactiveContext?: (kind: ProactiveKind) => Promise<ReplyContext | undefined>;
  /** Silence after a sentence (ms), by how it ended. */
  pauseAfter?: (prevText: string) => number;
  /** A reply (or speaking first) was recorded. */
  onTurnDone?: (e: { header?: Header; proactive: boolean; said: string }) => void;
  now?: () => number;
};

/**
 * Answers what the owner said, out loud. Sentences are spoken as they come (it does not wait for the whole
 * reply). It knows what was actually said, and when she is cut off, records only that.
 */
export class Talker {
  private cur: Turn | null = null;
  /** A reply made early (not played until the end is decided). */
  private early: Turn | null = null;
  readonly earlyStats = { used: 0, missed: 0 };
  private readonly now: () => number;

  constructor(private readonly d: TalkerDeps) {
    this.now = d.now ?? (() => performance.now());
  }

  /** Sentences kept back unheard (an early reply, or one waiting while the owner talks). */
  get heldClips(): number {
    const n = (t: Turn | null) => (t?.take.held ? t.take.lines.filter((l) => !l.played).length : 0);
    return n(this.cur) + n(this.early);
  }

  /** Making or saying a reply. */
  get busy(): boolean {
    return this.cur !== null;
  }

  /** A reply is being made early, at the owner's pause (not said yet). */
  get preparing(): boolean {
    return this.early !== null;
  }

  /**
   * The owner finished saying something: reply. If the last reply has not made a sound yet, both are
   * answered as one. If she is talking, she finishes the current sentence and drops the rest.
   */
  hear(text: string, timing?: HeardTiming): void {
    const user = this.userText(text);
    const early = this.early;
    this.early = null;
    this.yieldCurrent();
    if (early && early.user === user && !early.ac.signal.aborted) {
      // the early reply fits: play what it kept back
      this.earlyStats.used++;
      early.heardAt = this.now();
      early.timing = timing;
      this.cur = early;
      if (this.gateOpen()) this.release(early);
      else this.wait(early);
      return;
    }
    if (early) {
      this.earlyStats.missed++;
      this.abort(early);
    }
    const turn = this.newTurn(user, false);
    turn.timing = timing;
    this.cur = turn;
    void this.run(turn);
  }

  /** Speak first. Nothing (false) while a reply is being made or said. */
  speakUp(kind: ProactiveKind = 'silence'): boolean {
    if (this.cur || this.early) return false;
    const turn = this.newTurn('', false);
    turn.proactive = kind;
    this.cur = turn;
    void this.run(turn);
    return true;
  }

  /**
   * The voice paused (the end is not decided). Starts the reply but keeps it unheard; if hear() then gets
   * the same text, it plays.
   */
  prepare(text: string): void {
    this.cancelPrepared();
    const turn = this.newTurn(this.userText(text), true);
    this.early = turn;
    void this.run(turn);
  }

  /** The owner finished: play the reply that waited (nothing if a newer reply took its place). */
  resume(): void {
    const t = this.cur;
    if (!t?.waiting || !this.gateOpen()) return;
    t.waiting = false;
    this.d.log('  the owner finished, so the waiting reply plays');
    this.release(t);
  }

  /** Drops the early reply (they spoke again, or it was not an utterance). */
  cancelPrepared(): void {
    if (this.early) this.abort(this.early);
    this.early = null;
  }

  /** She was stopped by barge-in (the caller clears the playback). */
  interrupt(): void {
    this.cancelPrepared();
    const t = this.cur;
    if (!t) return;
    this.abort(t);
    this.cur = null;
    this.recordTurn(t, 'cut');
  }

  /** Forgets the conversation. */
  forget(): void {
    this.interrupt();
    this.d.dialogue.clear();
  }

  private gateOpen(): boolean {
    return this.d.canStart?.() ?? true;
  }

  private wait(t: Turn): void {
    t.waiting = true;
    this.d.log('  the owner is already talking again, so the reply waits unheard');
  }

  private abort(t: Turn): void {
    t.ac.abort();
    t.take.cancel();
  }

  /** If the last reply has not made a sound yet, it is answered together with this. */
  private userText(text: string): string {
    const prev = this.cur;
    return prev && !prev.take.lines.some((l) => l.played) ? `${prev.user} ${text}` : text;
  }

  /** Gives way: when she is talking, she finishes the current sentence and drops the rest. */
  private yieldCurrent(): void {
    const prev = this.cur;
    if (!prev) return;
    prev.ac.abort();
    this.cur = null;
    if (prev.waiting) this.d.log('  the waiting reply is dropped unheard, and made again with what came next');
    if (prev.take.lines.some((l) => l.played)) {
      this.d.speech.finishCurrent();
      this.recordTurn(prev, 'finish');
    } else prev.take.cancel();
  }

  private newTurn(user: string, early: boolean): Turn {
    const now = this.now();
    const turn: Turn = {
      user,
      ac: new AbortController(),
      take: undefined as unknown as SpeechTake,
      header: undefined,
      sentences: [],
      llmDone: false,
      t0: now,
      deferred: [],
      heardAt: now,
      waiting: false,
      onFirstAudio: [],
      early,
    };
    turn.take = this.d.speech.take({
      held: early,
      lookahead: this.d.lookahead ?? 2,
      // she does not start over the owner unless in the mood (checked before the first sentence)
      canStart: () => this.cur !== turn || this.gateOpen(),
      onWait: () => this.wait(turn),
      onFirstAudio: () => {
        for (const f of turn.onFirstAudio) f();
        turn.onFirstAudio = [];
      },
      onLineDone: () => this.finishIfComplete(),
    });
    return turn;
  }

  /** The reply is sure to be said: play what was kept back. */
  private release(t: Turn): void {
    t.take.release();
    for (const f of t.deferred) f();
    t.deferred = [];
    this.finishIfComplete();
  }

  /** Waits until the reply is sure to be said (runs at once otherwise). */
  private later(t: Turn, f: () => void): void {
    if (t.take.held) t.deferred.push(f);
    else f();
  }

  private async run(t: Turn): Promise<void> {
    const ms = () => Math.round(this.now() - t.t0);
    let firstToken = 0;
    let firstSentence = 0;
    const add = (text: string, move: string, pauseMs?: number) => {
      t.sentences.push({ text });
      // marks at the very start or end ("……ねえ", "そう？……") are a pause, not something to voice: what is read
      // loses them, and a leading "…" waits as a trailing one would (what she said keeps them)
      const lead = text.match(LEAD)?.[0] ?? '';
      const voiced = text.slice(lead.length).replace(TRAIL, '');
      const wait = (pauseMs ?? 0) + (TRAILING_OFF.test(lead) ? (this.d.pauseAfter?.('…') ?? 0) : 0);
      return t.take.add({ text: voiced || text, move, style: this.d.styleOf(text, move), pauseMs: wait || undefined });
    };

    try {
      let context: ReplyContext | undefined;
      try {
        context = t.proactive ? await this.d.proactiveContext?.(t.proactive) : await this.d.context?.(t.user);
      } catch (e) {
        this.d.log(`could not recall (replying without memory): ${e instanceof Error ? e.message : String(e)}`);
      }
      if (t.ac.signal.aborted) return;
      for await (const ev of this.d.dialogue.reply(t.user, { signal: t.ac.signal, context, proactive: t.proactive })) {
        if (t.ac.signal.aborted) return;
        if (ev.type === 'header') {
          t.header = ev.header;
          if (!firstToken) firstToken = ms();
          const mood = ev.header.mood;
          this.later(t, () => this.d.onFeeling?.(mood));
        } else if (ev.type === 'sentence') {
          // she chose to stay quiet (silent): lines written anyway are not read
          if (t.header?.move === 'silent') continue;
          // only marks ("……"): a silence, not read aloud (2026-11-28, the owner: the voice made a sound of it). It stays
          // in what she said, and the next sentence starts after the pause for a trailing "…"
          if (!CONTENT.test(ev.text)) {
            t.sentences.push({ text: ev.text });
            continue;
          }
          if (!firstSentence) {
            firstSentence = ms();
            t.firstSentenceAt = this.now();
          }
          const prev = t.sentences.at(-1);
          await add(ev.text, t.header?.move ?? 'react', prev ? this.d.pauseAfter?.(prev.text) : 0);
          if (t.ac.signal.aborted) return;
        } else {
          firstToken = Math.round(ev.firstTokenMs);
          const h = t.header;
          const line = `her (${h?.found ? `${h.move}, ${h.mood}` : 'no header'}) "${t.sentences.map((s) => s.text).join(' / ')}"`;
          if (h?.move === 'silent') this.d.log(`her (silent, ${h.mood}) (listened quietly)`); // no sound, so not waiting for one
          else if (t.sentences.length && !t.take.lines.length) this.d.log(`${line} (only a pause, nothing read aloud)`);
          else if (t.take.firstAudioAt && !t.take.held) this.d.log(line);
          else t.onFirstAudio.push(() => this.d.log(line));
        }
      }
    } catch (e) {
      if (t.ac.signal.aborted) return;
      const msg = `could not make a reply: ${e instanceof Error ? e.message : String(e)}`;
      this.later(t, () => this.d.log(msg));
      if (t.sentences.length === 0) void add(this.d.fallbackLine, 'deflate');
    }
    await t.take.settled();
    if (t.ac.signal.aborted) return;
    t.llmDone = true;
    const report = () => {
      const fromHeard = Math.max(0, Math.round(t.take.firstAudioAt - t.heardAt));
      this.d.log(
        t.early
          ? `  reply speed (from the pause): text ${firstToken}ms -> first sentence ${firstSentence}ms; made early (${fromHeard}ms from the end to the first sound, started ${Math.round(t.heardAt - t.t0)}ms ahead)`
          : `  reply speed (from the end of the utterance): text ${firstToken}ms -> first sentence ${firstSentence}ms -> first sound ${fromHeard}ms`,
      );
    };
    if (t.take.held || !t.take.firstAudioAt) t.deferred.push(report);
    else report();
    // where the time went, from the end of their voice to her first sound sent out (2026-11-28, the owner: faster replies)
    const timing = () => {
      const tm = t.timing;
      const sent = t.take.firstSentAt;
      if (!tm?.voiceEndedAt || !sent) return;
      const r = (x: number) => Math.round(x);
      const decided = tm.stopAt ?? t.heardAt;
      const ready = t.firstSentenceAt ?? t.take.firstAudioAt;
      this.d.log(
        `  timing: voice ended -> end decided ${r(decided - tm.voiceEndedAt)}ms -> transcript ${r(t.heardAt - decided)}ms -> ` +
          `first sentence ${ready <= t.heardAt ? `ready already (${r(t.heardAt - ready)}ms before)` : `${r(ready - t.heardAt)}ms`} -> ` +
          `voice made ${t.take.firstSynthMs ?? 0}ms, queued ${r(t.take.firstAudioAt - Math.max(ready, t.heardAt))}ms after -> sent ${r(sent - t.take.firstAudioAt)}ms; ` +
          `total ${r(sent - tm.voiceEndedAt)}ms`,
      );
    };
    // the first frame goes out a moment after it is queued
    setTimeout(timing, 300).unref?.();
    this.finishIfComplete();
  }

  /** Everything said: record it. */
  private finishIfComplete(): void {
    const t = this.cur;
    if (!t || !t.llmDone || t.take.held) return; // nothing is said while it waits
    if (t.take.lines.some((l) => l.played && !l.done)) return;
    this.cur = null;
    this.recordTurn(t, 'complete');
  }

  /** complete: all said. finish: the current sentence finished, the rest dropped. cut: stopped mid-sentence. */
  private recordTurn(t: Turn, how: 'complete' | 'finish' | 'cut'): void {
    const lines = t.take.lines;
    t.take.cancel();
    const played = lines.filter((l) => l.played);
    // the queue plays in order, so the first played sentence not done is the one being read
    const head = played.find((l) => !l.done);
    const said = played.filter((l) => l.done || (how !== 'complete' && l === head)).map((l) => l.text);
    const cut = how === 'cut' || (how === 'finish' && (!t.llmDone || said.length < t.sentences.length));
    let assistant: number | undefined;
    if (said.length > 0 && this.d.onSpoken) {
      const endedAt = Date.now();
      const startedAt = t.take.firstAudioAt ? endedAt - (this.now() - t.take.firstAudioAt) : endedAt;
      assistant = this.d.onSpoken({ text: said.join(''), interrupted: cut, header: t.header, startedAt: Math.round(startedAt), endedAt }) ?? undefined;
    }
    // speaking first answers nothing the owner said, so it takes no user id
    this.d.dialogue.record({ user: t.user, assistant: said.join(''), cut, header: t.header }, { user: t.proactive ? undefined : this.d.takeUserId?.(), assistant });
    this.d.onTurnDone?.({ header: t.header, proactive: !!t.proactive, said: said.join('') });
  }
}

/**
 * The silence after a sentence (2026-11-19), different every time within a range set by how it ended:
 * trailing off ("…") longer, a full stop medium, a clause ("、") short.
 */
export function pauseAfter(
  prevText: string,
  p: { sentence: [number, number]; clause: [number, number]; ellipsis: [number, number] },
  marks: { trailingOff: string[]; clause: string },
  rnd = Math.random,
): number {
  const t = prevText.trim();
  const last = [...t].at(-1) ?? '';
  const [lo, hi] = marks.trailingOff.some((m) => t.endsWith(m)) ? p.ellipsis : last && marks.clause.includes(last) ? p.clause : p.sentence;
  return Math.round(lo + (hi - lo) * rnd());
}
