import { z } from '@arklight/nimbi-kernel';
import type { Words } from './words.ts';

export const bargeInSchema = z
  .object({
    /**
     * When the owner is already talking again, she still talks over them if her mood is at least this
     * (in high spirits). Below it, the reply waits until they finish. Above 1: always waits.
     */
    talkOverMood: z.number().min(0).default(0.7),
    /**
     * While she is asleep, a sound shorter than this (voiced) does not count as calling her (breath, noise).
     * Awake, short sounds are no longer dropped for being short (2026-11-28): what they say decides.
     */
    minSpeechMs: z.number().int().nonnegative().default(300),
    /** A sound with no words this loud (peak dB) still counts (a clear sound, not breath). */
    keepShortAboveDb: z.number().min(-100).max(0).default(-12),
    /** Quick transcripts this early (ms from when watching began) say little, so they are not used. */
    minPartialMs: z.number().int().nonnegative().default(600),
    /** Stop words are used from this point on, even in early transcripts. */
    minStopWordMs: z.number().int().nonnegative().default(300),
    /**
     * How long she must be talked over before she stops, between these two by mood (0 to 1):
     * mood 0 (down, shaken) yieldMinMs, mood 1 (high spirits, confident) yieldMaxMs.
     */
    yieldMinMs: z.number().int().positive().default(650),
    yieldMaxMs: z.number().int().positive().default(3000),
    /** A stop word shortens that time to this share. */
    stopWordFactor: z.number().min(0).max(1).default(0.5),
    /** After a stop word, the silence that follows still counts as talking for this long. */
    stopWordGraceMs: z.number().int().nonnegative().default(300),
    /** Characters that make an utterance have content. */
    minContentChars: z.number().int().positive().default(4),
    /** No quick transcript at all: duck after being talked over this long. */
    hardSustainMs: z.number().int().positive().default(900),
    /** The longest utterance that can be a backchannel. */
    backchannelMaxMs: z.number().int().positive().default(1200),
    duckGainDb: z.number().max(0).default(-12),
    duckRampMs: z.number().int().positive().default(60),
    restoreRampMs: z.number().int().positive().default(150),
    /** A stop word said again within this long after she did not stop: she always stops. */
    repeatStopWithinMs: z.number().int().positive().default(6000),
  })
  .strict();
export type BargeInConfig = z.output<typeof bargeInSchema>;

/** What playback should do. */
export type Action =
  | { do: 'duck' }
  | { do: 'restore' }
  | { do: 'stop'; reason: 'explicit' | 'sustained' | 'forced' };

/** What an utterance was, once it ended. */
export type UtteranceKind =
  | 'stop_command' // "wait" and the like
  | 'backchannel' // a backchannel or laughter
  | 'noise' // a short sound that is not a word
  | 'turn'; // something with content (to be answered)

type Phase = 'idle' | 'listening' | 'watching' | 'ducked' | 'stopped';
type Heard = 'nothing' | 'stop_word' | 'content';

/**
 * Barge-in: when the owner talks while she speaks, whether to lower the volume or stop.
 *
 * The idea (2026-11-14, the owner's): she stops after being talked over for a while, and how long depends
 * on her mood (down or shaken: she stops at once; in high spirits: only after a long time). A stop word
 * shortens it. A backchannel does not even lower the volume; only content or a stop word does.
 *
 * It holds no clock and no audio: it is told "at this ms it sounded like this" and returns what to do.
 */
export class BargeInJudge {
  private phase: Phase = 'idle';
  private heard: Heard = 'nothing';
  /** Only a stop word so far; the next transcript tells whether it was quoted. */
  private pendingStop = false;
  private sawPartial = false;
  /** When a stop word did not stop her. Said again soon after, she always stops. */
  private unheededStopAt = -Infinity;

  constructor(
    private readonly cfg: BargeInConfig,
    private readonly words: Words,
    /** Mood (0 to 1). Higher: harder to stop. */
    private readonly mood: () => number = () => 0,
  ) {}

  get state(): Phase {
    return this.phase;
  }

  /** How long (ms) she must be talked over, in the current mood. */
  needMs(stopWord: boolean): number {
    const m = Math.max(0, Math.min(1, this.mood()));
    const general = this.cfg.yieldMinMs + (this.cfg.yieldMaxMs - this.cfg.yieldMinMs) * m;
    return stopWord ? general * this.cfg.stopWordFactor : general;
  }

  /** The owner started speaking. botSpeaking: she was talking at that moment. */
  speechStart(botSpeaking: boolean): Action[] {
    this.heard = 'nothing';
    this.pendingStop = false;
    this.sawPartial = false;
    this.phase = botSpeaking ? 'watching' : 'listening';
    return []; // a voice alone does not lower the volume (it may be a backchannel)
  }

  /** A transcript while they speak. audioMs: how much audio it covers. wallMs: real time since they started. */
  partial(text: string, audioMs: number, wallMs: number, now: number): Action[] {
    if (this.phase !== 'watching' && this.phase !== 'ducked') return [];
    if (audioMs < this.cfg.minStopWordMs) return [];
    const usable = audioMs >= this.cfg.minPartialMs;
    this.sawPartial = this.sawPartial || usable;

    const stop = this.words.matchStopWord(text);
    if (stop.kind === 'command') {
      if (stop.insist) return this.stopNow('forced');
      if (stop.rest === '' && !this.pendingStop) {
        // only the stop word: if a quote mark follows, it was quoted, so wait for one more transcript
        this.pendingStop = true;
        return [];
      }
      this.pendingStop = false;
      this.heard = 'stop_word';
      if (now - this.unheededStopAt <= this.cfg.repeatStopWithinMs) return this.stopNow('forced');
      return [...this.duck(), ...this.decide(audioMs, wallMs)];
    }

    this.pendingStop = false;
    if (!usable) return [];
    // a quoted stop word counts as ordinary talk
    if (this.words.contentChars(text) >= this.cfg.minContentChars) {
      if (this.heard !== 'stop_word') this.heard = 'content';
      return [...this.duck(), ...this.decide(audioMs, wallMs)];
    }
    return [];
  }

  /** Called regularly: time alone can stop her or lower the volume, between transcripts. */
  tick(audioMs: number, wallMs: number): Action[] {
    if (this.phase !== 'watching' && this.phase !== 'ducked') return [];
    // no transcript at all (recognition is behind)
    if (!this.sawPartial && this.heard === 'nothing' && !this.pendingStop) {
      if (audioMs >= this.needMs(false) + this.cfg.hardSustainMs) return this.stopNow('sustained');
      if (audioMs >= this.cfg.hardSustainMs) return this.duck();
      return [];
    }
    return this.decide(audioMs, wallMs);
  }

  /** The owner finished. text: the transcript of the whole utterance. */
  speechEnd(text: string, durationMs: number, wallMs: number, now: number): { kind: UtteranceKind; actions: Action[] } {
    const kind = this.classify(text, durationMs);
    const actions: Action[] = [];
    if (this.phase === 'watching' || this.phase === 'ducked') {
      if (kind === 'stop_command') {
        // a short "wait" may be noticed only once it is over
        this.heard = 'stop_word';
        if (now - this.unheededStopAt <= this.cfg.repeatStopWithinMs) actions.push(...this.stopNow('forced'));
        else actions.push(...this.decide(durationMs, wallMs));
        if (this.state !== 'stopped') this.unheededStopAt = now; // she let it pass
      }
      if (this.state === 'ducked') actions.push({ do: 'restore' });
    }
    this.phase = 'idle';
    this.pendingStop = false;
    return { kind, actions };
  }

  /** What an utterance was, from its text and length. */
  classify(text: string, durationMs: number): UtteranceKind {
    const w = this.words;
    if (w.isFiller(text)) return 'noise';
    if (w.contentChars(text) === 0 && !w.isBackchannel(text)) return 'noise';
    const stop = w.matchStopWord(text);
    if (stop.kind === 'command' && [...stop.rest].length < this.cfg.minContentChars) return 'stop_command';
    if (w.isBackchannel(text)) return durationMs <= this.cfg.backchannelMaxMs ? 'backchannel' : 'turn';
    return 'turn';
  }

  /** Not a backchannel: lower the volume. */
  private duck(): Action[] {
    if (this.phase !== 'watching') return [];
    this.phase = 'ducked';
    return [{ do: 'duck' }];
  }

  /** Talked over long enough? */
  private decide(audioMs: number, wallMs: number): Action[] {
    if (this.heard === 'stop_word') {
      // after a stop word, time keeps counting for a moment of silence (so a short "wait" can stop her)
      const counted = Math.min(wallMs, audioMs + this.cfg.stopWordGraceMs);
      return counted >= this.needMs(true) ? this.stopNow('explicit') : [];
    }
    if (this.heard === 'content') return audioMs >= this.needMs(false) ? this.stopNow('sustained') : [];
    return [];
  }

  private stopNow(reason: 'explicit' | 'sustained' | 'forced'): Action[] {
    if (this.phase !== 'watching' && this.phase !== 'ducked') return [];
    this.phase = 'stopped';
    return [{ do: 'stop', reason }];
  }
}
