/**
 * Mood: how hard she is to stop when talked over (0 to 1; higher = she keeps talking longer).
 * The feeling she acts in each reply moves it, and every reply it drifts back towards a baseline.
 * How much each feeling moves it, and the baseline, are part of the character (persona.mood).
 */
import type { ModuleContext, NimbiModule } from '@arklight/nimbi-kernel';
import { contentAfterSmallTalk } from './initiative.ts';
import { describeLiveliness, Liveliness } from './liveliness.ts';
import type { Persona } from './persona.ts';

export interface MoodService {
  /** 0 to 1. */
  readonly value: number;
  /** Sets it by hand (the `mood` command). */
  set(value: number): void;
}

/** Every reply: pull back towards the baseline by `pull`, then move by the feeling. Rounded to 0.01. */
export function nextMood(now: number, feeling: string, m: Persona['mood']): number {
  const v = Math.min(1, Math.max(0, now + (m.base - now) * m.pull + (m.shift[feeling] ?? 0)));
  return Math.round(v * 100) / 100;
}

export class MoodModule implements NimbiModule {
  readonly id = 'brain.mood';
  readonly provides = ['mood', 'liveliness'];
  readonly needs = ['persona'];
  private value = 0;
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const { persona, lang } = ctx.services.get('persona');
    const m = persona.mood;
    this.value = m.base;
    const change = (value: number, feeling?: string) => {
      const before = this.value;
      this.value = value;
      if (value !== before) ctx.bus.emit('brain.mood', { value, before, feeling });
    };
    ctx.bus.on('brain.feeling', ({ mood }) => change(nextMood(this.value, mood, m), mood));
    const self = this;
    ctx.services.provide('mood', {
      get value() {
        return self.value;
      },
      set: (v) => change(Math.min(1, Math.max(0, v))),
    });
    // how lively the talk is: what the owner says in a call (text has its own pace)
    const live = new Liveliness(persona.liveliness, m.base);
    const now = this.now;
    ctx.bus.on('brain.heard', (e) => {
      if (e.via !== 'voice' || (e.kind !== 'turn' && e.kind !== 'backchannel' && e.kind !== 'dropped')) return;
      const thin = !(e.kind === 'turn' && (!lang.phrases || contentAfterSmallTalk(e.text, lang.phrases) >= 4));
      live.heard(now(), { laughed: e.laughed, thin });
    });
    ctx.bus.on('brain.call-ended', () => live.clear());
    ctx.services.provide('liveliness', {
      get value() {
        return live.parts(now(), self.value).value;
      },
      parts: () => live.parts(now(), self.value),
      silence: () => live.silence(now()),
    });
    ctx.commands.register({
      name: 'lively',
      summary: 'show how lively the talk is now (0 to 1) and what makes it',
      permission: 'observe',
      run: ({ out }) => out(describeLiveliness(live.parts(now(), self.value))),
    });
    ctx.bus.on('brain.mood', ({ value, before, feeling }) => ctx.log.info(`mood ${before} -> ${value}${feeling ? ` (${feeling})` : ''}`));
    // how long she must be talked over before she stops, when the voice conversation runs
    const stopsAfter = () => {
      if (!ctx.services.has('talk')) return '';
      const y = ctx.services.get('talk').yieldMs();
      const sec = (ms: number) => (ms / 1000).toFixed(1);
      return `; talked over, she stops after about ${sec(y.general)} s, or ${sec(y.stopWord)} s with a stop word`;
    };
    ctx.commands.register({
      name: 'mood',
      usage: 'mood [0-1]',
      summary: 'show or set how hard she is to stop when talked over',
      description: 'Higher: she keeps talking longer when talked over (0: down or shaken, 1: in high spirits).\nEach reply moves it by the feeling she acted, and pulls it back towards the baseline.',
      permission: 'control',
      run: ({ args, out }) => {
        if (args[0] === undefined) {
          out(`mood ${this.value} (baseline ${m.base})${stopsAfter()}`);
          return;
        }
        const v = Number(args[0]);
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new Error(`wants a number from 0 to 1, got "${args[0]}"`);
        change(v);
        out(`mood ${this.value}${stopsAfter()}`);
      },
    });
  }

  async stop(): Promise<void> {}
}
