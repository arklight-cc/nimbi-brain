/**
 * Sleep and energy (2026-11-26, the owner's idea). She needs eight hours of sleep a day, and while asleep she answers
 * nothing: Discord shows her away (a moon), messages wait until she wakes, calls do not get her in.
 * - Energy: near full for a while after waking, then falling at a fair speed (persona [sleep]); told to replies.
 * - When: the eight hours the owner is usually quietest (from the log), not over a promise (the memory's plans):
 *   she does not fall asleep within an hour before one, and wakes a quarter of an hour before one.
 * - Called while asleep (a message, an invitation, /join, talking to her in the call): each time a chance to wake,
 *   higher the closer they are and the more often they call; then she is groggy, and dozes off again in about an hour
 *   (in a call: dozing, quiet; elsewhere: asleep again). How she looks dozing is the avatar's.
 * - Worn out in a call she dozes off there; tired, she is only told so (she may say good night herself).
 * - At a promise's time she reminds them.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule, type StatusService, type VoiceService } from '@arklight/nimbi-kernel';
import { describeNow } from './dialogue/dialogue.ts';
import { sigmoid } from './liveliness.ts';
import type { Plan } from './memory/extract.ts';
import type { Persona } from './persona.ts';
import { inHours } from './presence.ts';
import { fill } from './text.ts';

export const sleepConfigSchema = z
  .object({
    /** She sleeps. */
    on: z.boolean().default(true),
    /** Hours of sleep a day. */
    hours: z.number().positive().max(16).default(8),
    /** When to sleep, [from, to) hours; null: the hours the owner is usually quietest (the last two weeks). */
    window: z.tuple([z.number().min(0).max(24), z.number().min(0).max(24)]).nullable().default(null),
    /** Without enough of the owner's lines to tell (fewer than this), this window. */
    defaultWindow: z.tuple([z.number().min(0).max(24), z.number().min(0).max(24)]).default([2, 10]),
    minLines: z.number().int().nonnegative().default(40),
  })
  .strict();
export type SleepConfig = z.output<typeof sleepConfigSchema>;

export type SleepState = 'awake' | 'asleep' | 'groggy' | 'dozing';

export interface SleepService {
  readonly state: SleepState;
  /** Asleep or dozing: she answers nothing. */
  readonly asleep: boolean;
  /** 0 to 1. */
  energy(): number;
  /** Someone calls her while she sleeps (personId: absent for the owner). Whether she woke. */
  called(personId?: string, why?: string): boolean;
}

declare module '@arklight/nimbi-kernel' {
  interface NimbiEvents {
    /** She fell asleep, woke, was woken (groggy), or dozed off. For the avatar, and for messages that waited. */
    'brain.sleep': { state: SleepState; why: string };
  }
  interface NimbiServices {
    sleep: SleepService;
  }
}

type Weights = NonNullable<Persona['sleep']>;
const HOUR = 3_600_000;

/** Energy after hours awake: near full until about fullHours - 2·softHours, then falling. */
export const energyAfter = (w: Weights, hoursAwake: number) => 1 / (1 + Math.exp((hoursAwake - w.fullHours) / w.softHours));

/** The chance she wakes when called: σ(bias + closeness·stage + calls·(times called - 1)). */
export const wakeChance = (w: Weights, stage: number, calls: number) => sigmoid(w.wake.bias + w.wake.closeness * stage + w.wake.calls * Math.max(0, calls - 1));

/** The quietest run of `hours` hours in a day, from when someone spoke (ms); ties go to the one holding 4 a.m. */
export function quietestHours(times: readonly number[], hours: number): [number, number] {
  const n = Math.round(hours);
  const per = new Array<number>(24).fill(0);
  for (const t of times) per[new Date(t).getHours()]!++;
  let best = 0;
  let bestSum = Infinity;
  const holds4 = (from: number) => (4 - from + 24) % 24 < n;
  for (let from = 0; from < 24; from++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += per[(from + i) % 24]!;
    if (sum < bestSum || (sum === bestSum && holds4(from) && !holds4(best))) {
      best = from;
      bestSum = sum;
    }
  }
  return [best, (best + n) % 24];
}

type Kept = { state: SleepState; sleepStart: number; awakeSince: number; dozeAt: number };

export class SleepModule implements NimbiModule {
  readonly id = 'brain.sleep';
  readonly configSection = 'sleep';
  readonly provides = ['sleep'];
  readonly needs = ['persona'];
  readonly wants = ['memory', 'status', 'voice', 'talk', 'textAsk'];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(opts: { now?: () => number; random?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(sleepConfigSchema, ctx.config, 'sleep');
    const { persona, lang, settings } = ctx.services.get('persona');
    const w = persona.sleep;
    if (!cfg.on || !w) {
      ctx.log.info(`not sleeping (${!cfg.on ? 'sleep.on is off' : 'the persona has no [sleep]'})`);
      return;
    }
    const now = this.now;
    const rnd = this.random;
    const log = (m: string) => ctx.log.info(m);
    const memory = () => (ctx.services.has('memory') ? ctx.services.get('memory') : null);
    const status = (): StatusService | null => (ctx.services.has('status') ? ctx.services.get('status') : null);
    const voice = (): VoiceService | null => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const inCall = () => (voice()?.channelId ?? null) !== null;

    // ---- the state, kept in a file (a restart does not wake her) ----
    const path = join(ctx.dataDir, 'sleep.json');
    let st: Kept = { state: 'awake', sleepStart: 0, awakeSince: now(), dozeAt: 0 };
    try {
      if (existsSync(path)) st = { ...st, ...(JSON.parse(readFileSync(path, 'utf8')) as Partial<Kept>) };
    } catch {
      // a broken file: awake from now
    }
    const keep = () => {
      try {
        writeFileSync(path, JSON.stringify(st));
      } catch (e) {
        ctx.log.warn(`cannot keep the sleep state: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    /** Told once with the next reply after waking. */
    let wokeNote = '';
    const set = (state: SleepState, why: string) => {
      st.state = state;
      keep();
      status()?.set(state === 'asleep' || state === 'dozing' ? 'idle' : 'online');
      log(`${{ awake: 'awake', asleep: 'asleep', groggy: 'woken, groggy', dozing: 'dozing off' }[state]} (${why})`);
      ctx.bus.emit('brain.sleep', { state, why });
    };
    const energy = () => {
      const e = energyAfter(w, (now() - st.awakeSince) / HOUR);
      return st.state === 'groggy' ? Math.min(e, w.sleepyAt) : st.state === 'awake' ? e : 0;
    };

    // ---- when she sleeps: the owner's quietest hours, or the config's ----
    const windowNow = (): [number, number] => {
      if (cfg.window) return cfg.window;
      const m = memory();
      const times = m?.log?.spokeTimes(m.settings.ownerId, now() - 14 * 24 * HOUR, true) ?? [];
      return times.length >= cfg.minLines ? quietestHours(times, cfg.hours) : cfg.defaultWindow;
    };
    const plans = (): Plan[] => (memory()?.plans() ?? []).filter((p) => !p.dayOnly);
    const nextPlan = () => plans().find((p) => p.at > now());
    const wakeAt = () => {
      const rested = st.sleepStart + cfg.hours * HOUR;
      const p = plans().find((q) => q.at > st.sleepStart);
      return p && p.at - 15 * 60_000 < rested ? Math.max(st.sleepStart + HOUR, p.at - 15 * 60_000) : rested;
    };
    const fallAsleep = (why: string) => {
      st.sleepStart = now();
      set('asleep', why);
    };
    const wake = (why: string) => {
      const slept = (now() - st.sleepStart) / HOUR;
      st.awakeSince = now();
      wokeNote = w.wokeNote ? fill(w.wokeNote, { hours: Math.max(1, Math.round(slept)) }) : '';
      set('awake', why);
    };

    // ---- each minute ----
    const reminded = new Set<string>();
    const check = () => {
      const t = now();
      remind(t);
      if (st.state === 'awake') {
        const e = energy();
        const win = windowNow();
        // a promise within the hour, or under way (its first hour): she stays up for it
        const planSoon = plans().some((p) => p.at - t < HOUR && t - p.at < HOUR);
        const night = inHours(new Date(t).getHours(), win);
        if (e < w.exhaustedAt) {
          if (inCall()) {
            st.sleepStart = t;
            return set('dozing', `worn out in a call (energy ${Math.round(e * 100)}%)`);
          }
          return fallAsleep(`worn out (energy ${Math.round(e * 100)}%)`);
        }
        // her hours: asleep once nothing is going on (not in a call; a promise soon keeps her up)
        if (night && !planSoon && !inCall()) return fallAsleep(`her sleeping hours ${win[0]}:00-${win[1]}:00`);
      } else if (st.state === 'groggy') {
        if (t >= st.dozeAt) set(inCall() ? 'dozing' : 'asleep', 'dozed off again after being woken');
      } else {
        if (st.state === 'dozing' && !inCall()) set('asleep', 'the call ended while she dozed');
        if (t >= wakeAt()) wake(`slept ${((t - st.sleepStart) / HOUR).toFixed(1)} h`);
      }
    };
    // a promise's time: she reminds them (awake; not when they are already in her call)
    const remind = (t: number) => {
      for (const p of plans()) {
        const key = `${p.with}:${p.at}`;
        if (reminded.has(key) || p.at > t || t - p.at > 10 * 60_000) continue;
        reminded.add(key);
        if (st.state !== 'awake' && st.state !== 'groggy') continue;
        const ownerId = memory()?.settings.ownerId ?? 'owner';
        const isOwner = p.with === ownerId;
        if (isOwner && inCall() && voice()?.ownerChannel() === voice()?.channelId) continue;
        if (!ctx.services.has('textAsk') || !w.planNow) continue;
        const name = isOwner ? '' : (memory()?.names()[p.with] ?? p.with);
        log(`the time of a promise: "${p.what}" with ${isOwner ? 'the owner' : name}`);
        void ctx.services.get('textAsk').write({ id: p.with, name, owner: isOwner }, isOwner ? { kind: 'dm' } : { kind: 'dm', userId: p.with }, fill(w.planNow, { what: p.what }));
      }
    };

    // ---- being called while asleep ----
    const calls = new Map<string, number[]>();
    const called = (personId?: string, why = 'called'): boolean => {
      if (st.state === 'awake' || st.state === 'groggy') return true;
      const key = personId ?? '';
      const t = now();
      const times = [...(calls.get(key) ?? []).filter((x) => t - x < 10 * 60_000), t];
      calls.set(key, times);
      const stage = memory()?.stageIndex(personId) ?? 0;
      const p = wakeChance(w, stage, times.length);
      const yes = rnd() < p;
      log(`  ${why} while she ${st.state === 'dozing' ? 'dozes' : 'sleeps'} (closeness ${stage}, ${times.length} time(s) in 10 min -> ${Math.round(p * 100)}%): ${yes ? 'she wakes up' : 'she sleeps on'}`);
      if (!yes) return false;
      calls.delete(key);
      const [lo, hi] = w.dozeMinutes;
      st.dozeAt = t + (lo + rnd() * (hi - lo)) * 60_000;
      wokeNote = '';
      set('groggy', `${why}; dozes off again in about ${Math.round((st.dozeAt - t) / 60_000)} min`);
      return true;
    };

    // ---- what goes with replies: woke, groggy, tired; and promises with who she talks to ----
    const notes = (listener?: string): string | undefined => {
      let n = '';
      if (wokeNote) {
        n += wokeNote;
        wokeNote = '';
      }
      if (st.state === 'groggy') n += w.groggyNote;
      else {
        const e = energy();
        if (e < w.sleepyAt) n += w.sleepyNote;
        else if (e < w.tiredAt) n += w.tiredNote;
      }
      const mine = (memory()?.plans(listener ?? memory()?.settings.ownerId) ?? []).filter((p) => p.at > now());
      if (mine.length && w.plansNote) n += fill(w.plansNote, { plans: mine.slice(0, 3).map((p) => fill(w.planLine, { when: describeNow(new Date(p.at), lang), what: p.what })).join(lang.memory?.listSep ?? ', ') });
      return n || undefined;
    };
    if (ctx.services.has('talk')) {
      const talk = ctx.services.get('talk');
      talk.addContext(() => {
        const n = notes();
        return n ? { note: n } : undefined;
      });
      talk.addProactiveContext(() => {
        const n = notes();
        return n ? { note: n } : undefined;
      });
    }
    void settings;

    ctx.services.provide('sleep', {
      get state() {
        return st.state;
      },
      get asleep() {
        return st.state === 'asleep' || st.state === 'dozing';
      },
      energy,
      called,
    });
    // at start: the mark as she is; and a sleep that should have ended while stopped ends now
    ctx.bus.on('kernel.started', () => {
      status()?.set(st.state === 'asleep' || st.state === 'dozing' ? 'idle' : 'online');
      check();
    });
    this.timer = setInterval(check, 60_000);
    this.timer.unref?.();

    ctx.commands.register({
      name: 'sleep',
      summary: 'show or change her sleep (sleep now, wake, or show energy and hours)',
      usage: 'sleep [now | wake]',
      permission: 'control',
      run: ({ args, out }) => {
        if (args[0] === 'now') fallAsleep('the sleep command');
        else if (args[0] === 'wake') wake('the sleep command');
        const win = windowNow();
        out(`${st.state}; energy ${Math.round(energy() * 100)}% (awake ${((now() - st.awakeSince) / HOUR).toFixed(1)} h); sleeps ${win[0]}:00-${win[1]}:00${st.state === 'asleep' || st.state === 'dozing' ? `; wakes at ${new Date(wakeAt()).toLocaleTimeString()}` : ''}`);
        const p = nextPlan();
        if (p) out(`next promise: "${p.what}" at ${new Date(p.at).toLocaleString()}`);
      },
    });
    ctx.commands.register({
      name: 'plans',
      summary: 'show the promises she knows of',
      permission: 'observe',
      run: ({ out }) => {
        const all = memory()?.plans() ?? [];
        if (!all.length) return out('no promises');
        for (const p of all) out(`${new Date(p.at).toLocaleString()}${p.dayOnly ? ' (the day)' : ''}: "${p.what}" with ${p.with}`);
      },
    });
    log(`sleeping ${cfg.hours} h a day (${cfg.window ? `${cfg.window[0]}:00-${cfg.window[1]}:00` : 'in the hours the owner is usually quietest'}); now ${st.state}`);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
