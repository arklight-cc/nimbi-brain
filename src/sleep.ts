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
 * - Going to bed she does not fall asleep at once: in bed (away), sooner the more tired, later the more stirred up;
 *   in bed she may still answer a message, sleepily, less likely as sleep comes (2026-11-26, the owner).
 * - Dreams: through the night, each 90-minute cycle a chance of a dream, likelier towards morning, after short sleep
 *   (rebound) and when she went to bed stirred up. On waking she may remember it (likelier when the dream was in the
 *   last cycle, or when woken); then the model writes it from the last days' events, and the first reply is told.
 *   Dreams are dreams: told only as one, and extraction keeps them apart from what happened.
 */
import { join } from 'node:path';
import { parseSection, z, type BodyState, type ModuleContext, type NimbiModule, type StatusService, type VoiceService } from '@arklight/nimbi-kernel';
import { describeNow } from './dialogue/dialogue.ts';
import { personaTraits } from './dialogue/prompt.ts';
import { sigmoid } from './liveliness.ts';
import type { Plan } from './memory/extract.ts';
import type { Persona } from './persona.ts';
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
    /** In her night with nobody talking to her this long (minutes), she goes to bed by herself. */
    idleMinutes: z.number().nonnegative().default(20),
  })
  .strict();
export type SleepConfig = z.output<typeof sleepConfigSchema>;

export type SleepState = 'awake' | 'bed' | 'asleep' | 'groggy' | 'dozing';

export interface SleepService {
  readonly state: SleepState;
  /** Asleep or dozing: she answers nothing. */
  readonly asleep: boolean;
  /** In bed, asleep or dozing: away (no speaking first, no DMs, no joining). */
  readonly away: boolean;
  /** In bed: whether she answers this message (sleepily); less likely as sleep comes, and it keeps her up a little. */
  bedReply(): boolean;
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

/** How she is, for a body (the kernel's body.state). */
export const bodyState = (s: SleepState): BodyState => ({ awake: 'awake', groggy: 'drowsy', dozing: 'drowsy', bed: 'away', asleep: 'asleep' } as const)[s];

/** Hours from a bedtime to a time of day, -12 to 12 (negative: before it). */
export const sinceBedtime = (hourOfDay: number, bedtime: number) => ((((hourOfDay - bedtime + 12) % 24) + 24) % 24) - 12;

/** Her body clock's pull to sleep, 0 to 1: rising from lead hours before her bedtime, low again once her night is over. */
export const nightPull = (w: Weights, d: number, hours: number) => sigmoid((d + w.night.lead) / w.night.soft) * sigmoid((hours - d) / w.night.soft);

/**
 * Energy: how long she has been up, her body clock, and fun.
 * awake: hours awake; d: hours since her bedtime (sinceBedtime); lively: how lively the talk is (0 to 1).
 */
export function energyOf(w: Weights, o: { awake: number; d: number; hours: number; lively?: number }): number {
  return sigmoid((w.fullHours - o.awake) / w.softHours - w.night.depth * nightPull(w, o.d, o.hours) + w.fun * (o.lively ?? 0));
}

/**
 * Her bedtime after falling asleep at `fell` (hour of day): moved towards it by rate, at most max hours. A sleep more
 * than shift.window hours from her bedtime is a nap and moves nothing (2026-11-28: naps in the afternoon had moved
 * it from 21:00 to 14:00, a little each time).
 */
export function shiftBedtime(w: Weights, bedtime: number, fell: number): number {
  const d = sinceBedtime(fell, bedtime);
  if (Math.abs(d) > w.shift.window) return bedtime;
  return (((bedtime + Math.max(-w.shift.max, Math.min(w.shift.max, d * w.shift.rate))) % 24) + 24) % 24;
}

/** Her bedtime after a day: back towards the usual by at most back hours. */
export function settleBedtime(w: Weights, bedtime: number, usual: number): number {
  const d = sinceBedtime(usual, bedtime);
  return (((bedtime + Math.max(-w.shift.back, Math.min(w.shift.back, d))) % 24) + 24) % 24;
}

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

/** Minutes from going to bed to sleep: sooner the more tired, later the more stirred up (0 to 1). */
export const latencyMinutes = (w: Weights, energy: number, stirred: number) => w.latency.min + w.latency.energy * energy + w.latency.stirred * stirred;

/**
 * The night's dreams: a cycle of 90 minutes each, a chance each σ(bias + late·(k / cycles) + rebound·[short sleep before]
 * + stirred·stirred). Whether there was one, and whether it was in the last cycle (close to waking).
 */
export function dreamNight(w: Weights, o: { sleptHours: number; shortBefore: number; stirred: number }, rnd: () => number): { dreamt: boolean; last: boolean } {
  const n = Math.floor((o.sleptHours * 60) / 90);
  let dreamt = false;
  let last = false;
  for (let k = 1; k <= n; k++) {
    const p = sigmoid(w.dream.bias + w.dream.late * (k / n) + w.dream.rebound * o.shortBefore + w.dream.stirred * o.stirred);
    const yes = rnd() < p;
    dreamt ||= yes;
    if (k === n) last = yes;
  }
  return { dreamt, last };
}

/** Whether she remembers it: σ(bias + last·[in the last cycle] + woken·[woken by someone]). */
export const recallChance = (w: Weights, o: { last: boolean; woken: boolean }) => sigmoid(w.recall.bias + (o.last ? w.recall.last : 0) + (o.woken ? w.recall.woken : 0));

/** bedtime: her body clock's bedtime (hour of day, may be fractional); null: the usual one. */
type Kept = {
  state: SleepState;
  sleepStart: number;
  awakeSince: number;
  dozeAt: number;
  bedtime: number | null;
  /** In bed: when sleep comes, and how stirred up she went to bed (0 to 1). */
  fallAt?: number;
  bedLen?: number;
  stirred?: number;
  /** Hours she slept the night before (a short one: more dreams). */
  lastSlept?: number;
};

export class SleepModule implements NimbiModule {
  readonly id = 'brain.sleep';
  readonly configSection = 'sleep';
  readonly provides = ['sleep'];
  readonly needs = ['persona'];
  readonly wants = ['memory', 'status', 'voice', 'talk', 'textAsk', 'liveliness', 'presence', 'mood', 'llm'];
  private timer: ReturnType<typeof setInterval> | null = null;
  private offStarted: (() => void) | null = null;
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

    // ---- the state, kept in state.db (a restart does not wake her; taken over from sleep.json once) ----
    let st: Kept = { state: 'awake', sleepStart: 0, awakeSince: now(), dozeAt: 0, bedtime: null };
    const kept = ctx.state.adopt<Partial<Kept>>('sleep', join(ctx.dataDir, 'sleep.json'));
    if (kept && typeof kept === 'object') st = { ...st, ...kept };
    const keep = () => {
      try {
        ctx.state.set('sleep', st);
      } catch (e) {
        ctx.log.warn(`cannot keep the sleep state: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    /** Told once with the next reply after waking. */
    let wokeNote = '';
    /** A state the sleep command holds her in (for trying things), whatever the clock says; not kept over a restart. */
    let held: SleepState | null = null;
    const set = (state: SleepState, why: string) => {
      if (held && state !== held) return;
      st.state = state;
      keep();
      status()?.set(state === 'awake' || state === 'groggy' ? 'online' : 'idle');
      log(`${{ awake: 'awake', bed: 'in bed', asleep: 'asleep', groggy: 'woken, groggy', dozing: 'dozing off' }[state]} (${why})`);
      ctx.bus.emit('brain.sleep', { state, why });
      ctx.bus.emit('body.state', { state: bodyState(state) });
    };
    // ---- her usual hours (the owner's quietest, or the config's), and her body clock's bedtime ----
    const usualWindow = (): [number, number] => {
      if (cfg.window) return cfg.window;
      const m = memory();
      const times = m?.log?.spokeTimes(m.settings.ownerId, now() - 14 * 24 * HOUR, true) ?? [];
      return times.length >= cfg.minLines ? quietestHours(times, cfg.hours) : cfg.defaultWindow;
    };
    const bedtime = () => st.bedtime ?? usualWindow()[0];
    const hourOf = (t: number) => {
      const d = new Date(t);
      return d.getHours() + d.getMinutes() / 60;
    };
    /** Hours since her bedtime now (-12 to 12). */
    const sinceBed = () => sinceBedtime(hourOf(now()), bedtime());
    const lively = () => (inCall() && ctx.services.has('liveliness') ? ctx.services.get('liveliness').value : 0);
    const energy = () => {
      const e = energyOf(w, { awake: (now() - st.awakeSince) / HOUR, d: sinceBed(), hours: cfg.hours, lively: lively() });
      return st.state === 'groggy' ? Math.min(e, w.sleepyAt) : st.state === 'awake' ? e : 0;
    };
    const fmt = (h: number) => `${Math.floor(h)}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;
    /** The last time someone talked with her (her night alone: she goes to bed by herself). */
    let lastTalkAt = now();
    ctx.bus.on('brain.heard', () => {
      lastTalkAt = now();
    });
    ctx.bus.on('brain.said', () => {
      lastTalkAt = now();
    });
    const plans = (): Plan[] => (memory()?.plans() ?? []).filter((p) => !p.dayOnly);
    const nextPlan = () => plans().find((p) => p.at > now());
    const wakeAt = () => {
      const rested = st.sleepStart + cfg.hours * HOUR;
      const p = plans().find((q) => q.at > st.sleepStart);
      return p && p.at - 15 * 60_000 < rested ? Math.max(st.sleepStart + HOUR, p.at - 15 * 60_000) : rested;
    };
    /** How stirred up she is (0 to 1): her mood away from its baseline. */
    const stirred = () => {
      if (!ctx.services.has('mood')) return 0;
      return Math.min(1, Math.abs(ctx.services.get('mood').value - persona.mood.base) / 0.3);
    };
    /** Going to bed: in bed first, asleep when sleep comes. */
    const goToBed = (why: string) => {
      const s0 = stirred();
      const min = latencyMinutes(w, energy(), s0) * (0.7 + rnd() * 0.6);
      st.fallAt = now() + min * 60_000;
      st.bedLen = min * 60_000;
      st.stirred = s0;
      set('bed', `${why}; asleep in about ${Math.round(min)} min (energy ${Math.round(energy() * 100)}%, stirred ${Math.round(s0 * 100)}%)`);
    };
    const fallAsleep = (why: string, state: 'asleep' | 'dozing' = 'asleep') => {
      st.sleepStart = now();
      // her body clock moves towards when she actually fell asleep (late nights shift it)
      const before = bedtime();
      st.bedtime = shiftBedtime(w, before, hourOf(now()));
      set(state, `${why}; ${st.bedtime === before ? `a nap away from her night, her bedtime stays ${fmt(before)}` : `her bedtime ${fmt(before)} -> ${fmt(st.bedtime)}`}`);
    };
    // ---- dreams ----
    /** The dream she remembers (told with the first reply; forgotten after an hour). */
    let dream: { text: string; at: number } | null = null;
    const dreamOf = async (sleptHours: number, woken: boolean) => {
      const night = dreamNight(w, { sleptHours, shortBefore: (st.lastSlept ?? cfg.hours) < cfg.hours - 2 ? 1 : 0, stirred: st.stirred ?? 0 }, rnd);
      if (!night.dreamt) return log('  no dream she remembers');
      const p = recallChance(w, { last: night.last, woken });
      if (rnd() >= p) return log(`  she dreamt, but does not remember it (${Math.round(p * 100)}%)`);
      const prompt = persona.texts.dream;
      const store = memory()?.store;
      if (!prompt || !ctx.services.has('llm')) return;
      // the last days' events, and one from about a week ago (dreams pick those up too)
      const t = now();
      const evs = store?.events({ limit: 60 }) ?? [];
      const recent = evs.filter((e) => t - e.occurred_at < 3 * 24 * HOUR).slice(0, 4);
      const lag = evs.find((e) => t - e.occurred_at > 5 * 24 * HOUR && t - e.occurred_at < 8 * 24 * HOUR);
      const lines = [...recent, ...(lag ? [lag] : [])].map((e) => `- ${e.topic}: ${e.summary}${e.feeling ? `（${e.feeling}）` : ''}`).join('\n');
      try {
        let out = '';
        for await (const c of ctx.services.get('llm').forRole('dialogue').stream({
          system: [{ text: `${prompt}\n\n${personaTraits(persona, settings)}`, stable: true }],
          messages: [{ role: 'user', text: lines || '-' }],
          maxOutputTokens: 200,
        }))
          out += c;
        const text = out.replace(/\s+/g, ' ').trim().slice(0, 200);
        if (!text) return;
        dream = { text, at: now() };
        log(`  she remembers a dream (${Math.round(p * 100)}%): "${text}"`);
      } catch (e) {
        log(`  could not make the dream: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const wake = (why: string) => {
      const slept = (now() - st.sleepStart) / HOUR;
      st.awakeSince = now();
      // and back towards her usual hours, a little each day
      st.bedtime = settleBedtime(w, bedtime(), usualWindow()[0]);
      wokeNote = w.wokeNote ? fill(w.wokeNote, { hours: Math.max(1, Math.round(slept)) }) : '';
      const dreaming = dreamOf(slept, false);
      st.lastSlept = slept;
      // the dream first (it goes with her first reply), then awake
      void dreaming.finally(() => set('awake', why));
    };

    // ---- each minute ----
    const reminded = new Set<string>();
    const check = () => {
      const t = now();
      remind(t);
      // held by the sleep command: nothing moves her
      if (held) return;
      if (st.state === 'awake') {
        const e = energy();
        // a promise within the hour, or under way (its first hour): she stays up for it
        const planSoon = plans().some((p) => p.at - t < HOUR && t - p.at < HOUR);
        const d = sinceBed();
        const night = d >= 0 && d < cfg.hours;
        if (e < w.exhaustedAt && !planSoon) return fallAsleep(`worn out${inCall() ? ' in a call' : ''} (energy ${Math.round(e * 100)}%)`, inCall() ? 'dozing' : 'asleep');
        // her night, and nobody has talked with her for a while (not in a call): she goes to bed by herself
        if (night && !planSoon && !inCall() && t - lastTalkAt >= cfg.idleMinutes * 60_000) return goToBed(`her night (bedtime ${fmt(bedtime())}), nobody around`);
      } else if (st.state === 'bed') {
        if (t >= (st.fallAt ?? t)) fallAsleep('sleep came');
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
      if (st.state === 'awake' || st.state === 'groggy' || st.state === 'bed') return true;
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
      // woken in the night: a dream is fresh
      void dreamOf((t - st.sleepStart) / HOUR, true);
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
      // the dream she remembers: once, within the hour after waking (in her words if she tells it; it is a dream)
      if (dream) {
        if (now() - dream.at < HOUR) n += fill(st.state === 'groggy' ? w.dreamFoggyNote || w.dreamNote : w.dreamNote, { dream: dream.text });
        dream = null;
      }
      if (st.state === 'bed') n += w.inBedNote;
      else if (st.state === 'groggy') n += w.groggyNote;
      else {
        const e = energy();
        if (e < w.sleepyAt) n += w.sleepyNote;
        else if (e < w.tiredAt) n += w.tiredNote;
        // near or past her bedtime, or very sleepy: she may go to bed (she decides when)
        const d = sinceBed();
        if (w.bedNote && ((d >= -1 && d < cfg.hours) || e < w.sleepyAt)) n += w.bedNote;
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

    // she went to bed (sleep at the end of the header): after her line, out of the call if she is in one, and asleep
    ctx.bus.on('brain.said', (e) => {
      if (e.act !== 'sleep' || st.state !== 'awake' || held) return;
      const go = () => {
        if (inCall() && ctx.services.has('presence')) ctx.services.get('presence').leave('she went to bed');
        goToBed('she said good night and went to bed');
      };
      if (e.via === 'voice') setTimeout(go, 1500).unref?.();
      else go();
    });

    ctx.services.provide('sleep', {
      get state() {
        return st.state;
      },
      get asleep() {
        return st.state === 'asleep' || st.state === 'dozing';
      },
      get away() {
        return st.state === 'bed' || st.state === 'asleep' || st.state === 'dozing';
      },
      bedReply: () => {
        if (st.state !== 'bed') return true;
        const t = now();
        const left = Math.max(0, (st.fallAt ?? t) - t);
        // likelier at first, less as sleep comes (down to a tenth); answering keeps her up a few more minutes
        const p = w.bedReply * Math.max(0.1, Math.min(1, left / Math.max(60_000, st.bedLen ?? left)));
        const yes = rnd() < p;
        log(`  a message while she is in bed (sleep in ${Math.round(left / 60_000)} min -> ${Math.round(p * 100)}%): ${yes ? 'answers it, sleepily' : 'lets it wait'}`);
        if (yes) st.fallAt = (st.fallAt ?? t) + 3 * 60_000;
        return yes;
      },
      energy,
      called,
    });
    // at start: the mark as she is; and a sleep that should have ended while stopped ends now
    ctx.bus.on('kernel.started', () => {
      status()?.set(st.state === 'awake' || st.state === 'groggy' ? 'online' : 'idle');
      check();
    });
    this.timer = setInterval(check, 60_000);
    this.timer.unref?.();

    ctx.commands.register({
      name: 'sleep',
      summary: 'show or change her sleep (sleep now, wake, clock: her body clock back to usual, hold: keep her in a state for trying things, or show energy and hours)',
      usage: 'sleep [now | bed | wake | clock | hold awake|bed|asleep|groggy|dozing|off]',
      permission: 'control',
      run: ({ args, out, err }) => {
        if (args[0] === 'hold') {
          const want = args[1];
          if (want === 'off') {
            if (held) log(`no longer held ${held} (the sleep command): her clock and her energy move her again`);
            held = null;
          } else if (want === 'awake' || want === 'bed' || want === 'asleep' || want === 'groggy' || want === 'dozing') {
            held = null;
            if (want === 'asleep' || want === 'dozing') st.sleepStart = now();
            else st.awakeSince = now();
            set(want, 'held by the sleep command');
            held = want;
          } else {
            err('sleep hold wants: awake, bed, asleep, groggy, dozing or off');
            return 2;
          }
        } else if (held && args[0]) {
          err(`held ${held}: sleep hold off first`);
          return 1;
        } else if (args[0] === 'now') fallAsleep('the sleep command');
        else if (args[0] === 'bed') goToBed('the sleep command');
        else if (args[0] === 'wake') wake('the sleep command');
        // her body clock back to the usual hours at once
        else if (args[0] === 'clock') {
          st.bedtime = null;
          keep();
          log('her body clock back to her usual hours (the sleep command)');
        }
        const u = usualWindow();
        out(`${st.state}${held ? ' (held)' : ''}; energy ${Math.round(energy() * 100)}% (awake ${((now() - st.awakeSince) / HOUR).toFixed(1)} h); her bedtime now ${fmt(bedtime())} (usually ${u[0]}:00), ${cfg.hours} h${st.state === 'asleep' || st.state === 'dozing' ? `; wakes at ${new Date(wakeAt()).toLocaleTimeString()}` : ''}`);
        const p = nextPlan();
        if (p) out(`next promise: "${p.what}" at ${new Date(p.at).toLocaleString()}`);
      },
    });
    ctx.commands.register({
      name: 'plans',
      usage: 'plans [--json]',
      summary: 'show the promises she knows of',
      description: 'Promises not past (or within two hours), soonest first. --json: one JSON object a line (at in ms, dayOnly, what, with, name), for the GUI.',
      permission: 'observe',
      options: [{ name: 'json', summary: 'one JSON object a line' }],
      run: ({ opts, out }) => {
        const m = memory();
        const all = m?.plans() ?? [];
        if (opts.json) {
          const names = m?.names() ?? {};
          for (const p of all) out(JSON.stringify({ at: p.at, dayOnly: p.dayOnly, what: p.what, with: p.with, name: names[p.with] ?? '' }));
          return;
        }
        if (!all.length) return out('no promises');
        for (const p of all) out(`${new Date(p.at).toLocaleString()}${p.dayOnly ? ' (the day)' : ''}: "${p.what}" with ${p.with}`);
      },
    });
    ctx.commands.register({
      name: 'plan',
      usage: 'plan add <YYYY-MM-DD>[T<HH:MM>] <what> | plan drop <at> <what>',
      summary: 'add a promise with the owner, or forget one',
      description:
        'add: a promise with the owner at that local time (a day without a time: the day only, kept at noon). drop: forget the promise at <at> (ms, as plans --json shows) with that what; whoever it is with.',
      permission: 'memory',
      run: ({ args, out }) => {
        const m = memory();
        if (!m) throw new Error('memory is not running');
        const [sub, when, ...rest] = args;
        const what = rest.join(' ').trim();
        if (sub === 'add') {
          const at = planAt(when ?? '');
          if (!at) throw new Error(`a day as YYYY-MM-DD or YYYY-MM-DDTHH:MM, got "${when ?? ''}"`);
          if (!what) throw new Error('what is the promise?');
          m.addPlan({ what, with: m.settings.ownerId ?? 'owner', at: at.at, dayOnly: at.dayOnly, madeAt: now() });
          return out(`kept: "${what}" at ${new Date(at.at).toLocaleString()}${at.dayOnly ? ' (the day)' : ''}`);
        }
        if (sub === 'drop') {
          const at = Number(when);
          const p = m.plans().find((q) => q.at === at && q.what === what);
          if (!Number.isFinite(at) || !p || !m.dropPlan(p)) throw new Error(`no promise "${what}" at ${when ?? ''}`);
          return out(`forgot: "${what}"`);
        }
        throw new Error('plan add <day>[T<time>] <what> | plan drop <at> <what>');
      },
    });
    log(`sleeping ${cfg.hours} h a day (usually from ${usualWindow()[0]}:00${cfg.window ? '' : ', the owner\'s quietest hours'}; her bedtime now ${fmt(bedtime())}); now ${st.state}`);
    ctx.bus.emit('body.state', { state: bodyState(st.state) });
    // a module started after this one (the body, whose thread works out her pose) missed that: told again
    this.offStarted = ctx.bus.on('module.started', ({ id }) => {
      if (id !== this.id) ctx.bus.emit('body.state', { state: bodyState(st.state) });
    });
  }

  async stop(): Promise<void> {
    this.offStarted?.();
    this.offStarted = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** A promise's time from YYYY-MM-DD (the day only: noon) or YYYY-MM-DDTHH:MM, local time; null when not one. */
export function planAt(text: string): { at: number; dayOnly: boolean } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2}))?$/.exec(text.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const dayOnly = m[4] === undefined;
  const t = new Date(y, mo, d, dayOnly ? 12 : Number(m[4]), dayOnly ? 0 : Number(m[5]));
  if (t.getFullYear() !== y || t.getMonth() !== mo || t.getDate() !== d || (!dayOnly && (Number(m[4]) > 23 || Number(m[5]) > 59))) return null;
  return { at: t.getTime(), dayOnly };
}
