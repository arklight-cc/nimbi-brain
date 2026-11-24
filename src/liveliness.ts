/**
 * How lively the talk is now (0 to 1), from what has been heard (2026-11-25, the owner's idea: chances by
 * degree, not fixed counts). Goodbyes, speaking first and DMs turn it, with other signals, into chances.
 *
 *   x = bias + laugh·laughs + tempo·(turns a minute - tempoMid) + mood·(mood - mood base) - weak·thin answers
 *   L = 1 / (1 + e^-x)
 *
 * laughs, turns and thin answers are counts that halve every halfLifeSec (older ones count less). The weights
 * are part of the character (persona [liveliness]).
 */
import { z } from '@arklight/nimbi-kernel';

export const livelinessSchema = z
  .object({
    /** Seconds for a laugh, a turn or a thin answer to count half. */
    halfLifeSec: z.number().positive().default(300),
    bias: z.number().default(-1.5),
    laugh: z.number().default(0.8),
    tempo: z.number().default(0.5),
    /** Turns a minute that count as neither lively nor flat. */
    tempoMid: z.number().nonnegative().default(2),
    mood: z.number().default(3),
    weak: z.number().default(0.8),
  })
  .strict();
export type LivelinessWeights = z.output<typeof livelinessSchema>;

export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** A count that halves every halfLife (ms). */
export class Decaying {
  private v = 0;
  private at = 0;
  constructor(private readonly halfLifeMs: number) {}
  value(now: number): number {
    return this.at ? this.v * 0.5 ** ((now - this.at) / this.halfLifeMs) : 0;
  }
  add(now: number, n = 1): void {
    this.v = this.value(now) + n;
    this.at = now;
  }
  clear(): void {
    this.v = 0;
    this.at = 0;
  }
}

export type LivelinessParts = { laughs: number; perMinute: number; mood: number; weak: number; x: number; value: number };

export interface LivelinessService {
  /** 0 to 1 now. */
  readonly value: number;
  /** The parts, for the log and the `lively` command. */
  parts(): LivelinessParts;
  /** Nothing came after her line (speaking first counts it). */
  silence(): void;
}

export class Liveliness {
  private readonly laughs: Decaying;
  private readonly turns: Decaying;
  private readonly weak: Decaying;

  constructor(
    private readonly w: LivelinessWeights,
    private readonly moodBase: number,
  ) {
    const ms = w.halfLifeSec * 1000;
    this.laughs = new Decaying(ms);
    this.turns = new Decaying(ms);
    this.weak = new Decaying(ms);
  }

  /** Something the owner said. thin: no content (a backchannel, a short answer, a dropped sound); laughter is not thin. */
  heard(now: number, o: { laughed: boolean; thin: boolean }): void {
    this.turns.add(now);
    if (o.laughed) this.laughs.add(now);
    else if (o.thin) this.weak.add(now);
  }

  /** Nothing came after her line. */
  silence(now: number): void {
    this.weak.add(now);
  }

  /** A new call: start from nothing. */
  clear(): void {
    this.laughs.clear();
    this.turns.clear();
    this.weak.clear();
  }

  parts(now: number, mood: number): LivelinessParts {
    const w = this.w;
    const laughs = this.laughs.value(now);
    // a halving count holds about rate × halfLife / ln 2 of them
    const perMinute = this.turns.value(now) / (w.halfLifeSec / Math.LN2 / 60);
    const weak = this.weak.value(now);
    const x = w.bias + w.laugh * laughs + w.tempo * (perMinute - w.tempoMid) + w.mood * (mood - this.moodBase) - w.weak * weak;
    return { laughs, perMinute, mood, weak, x, value: sigmoid(x) };
  }
}

/** "lively 0.94 (laughs 3.0, 4.0 turns a minute, mood 0.6, thin 0.0)". */
export function describeLiveliness(p: LivelinessParts): string {
  const f = (n: number) => n.toFixed(1);
  return `lively ${p.value.toFixed(2)} (laughs ${f(p.laughs)}, ${f(p.perMinute)} turns a minute, mood ${p.mood}, thin ${f(p.weak)})`;
}
