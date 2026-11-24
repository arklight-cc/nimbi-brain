/**
 * Presence: joining and leaving calls, greeting, goodbye (2026-11-20, the owner's idea).
 * - stay "called": not in a call until invited (by text; the text conversation calls join()), then she joins
 *   the call the owner is in and follows them when they move. stay "always": she joins voiceChannelId at start
 *   and stays.
 * - When the owner joins her call she greets them, at once or after a while; if they speak first, she does not.
 * - When they may have said goodbye, dice decide whether she holds them back this time (holdChance: by how
 *   lively the talk is, closeness, insisting, night; less each time she held them); the reply is told so, and
 *   writes bye if it really is goodbye and she lets them go; then she leaves.
 * - When they leave the call and do not come back, the call ends (and she leaves, when she was invited).
 * The final call on invitations and goodbyes is the reply's (join and bye in the header); code only adds a note.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule, type VoiceService } from '@arklight/nimbi-kernel';
import { isFarewell } from './initiative.ts';
import { sigmoid } from './liveliness.ts';
import type { Persona } from './persona.ts';

export const presenceConfigSchema = z
  .object({
    /** called: joins when invited, follows the owner. always: joins voiceChannelId at start and stays. */
    stay: z.enum(['called', 'always']).default('called'),
    voiceChannelId: z.string().default(''),
    /** Greets the owner when they join her call (2026-11-19, the owner's idea). */
    greetOnJoin: z.boolean().default(true),
    /** Chance of greeting at once (1 to 3 s); otherwise after greetDelaySec. */
    greetNowChance: z.number().min(0).max(1).default(0.4),
    greetDelaySec: z.tuple([z.number().nonnegative(), z.number().nonnegative()]).default([6, 20]),
    /**
     * After a possible goodbye, how many of the owner's next lines are still taken as maybe goodbye (each goodbye
     * word starts it again): "no, really, I'm going" after she held them back need not say goodbye again.
     */
    byeTurns: z.number().int().nonnegative().default(3),
    /** The owner left the call and did not come back for this long (seconds): the call ends. */
    endCallAfterLeaveSeconds: z.number().nonnegative().default(60),
  })
  .strict();
export type PresenceConfig = z.output<typeof presenceConfigSchema>;

export type CallEndReason = 'owner-left' | 'goodbye' | 'asked' | 'removed';

export interface PresenceService {
  /** Joins the call the owner is in. arrive: she was called, so she says a word once in. */
  joinOwner(why: string, o?: { arrive?: boolean }): Promise<boolean>;
  /** Leaves the call and ends it. */
  leave(why: string): void;
}

declare module '@arklight/nimbi-kernel' {
  interface NimbiEvents {
    /** A call is over (memory folds it in, the diary is written). */
    'brain.call-ended': { why: string; reason: CallEndReason };
  }
  interface NimbiServices {
    presence: PresenceService;
  }
}

type HoldWeights = NonNullable<Persona['presence']>['hold'];

/** Whether an hour (0 to 23) is in [from, to) (from > to goes over midnight). */
export function inHours(hour: number, [from, to]: readonly [number, number]): boolean {
  return from <= to ? hour >= from && hour < to : hour >= from || hour < to;
}

/** The chance she holds them back at a goodbye (0 after max times held). */
export function holdChance(w: HoldWeights, o: { lively: number; stage: number; insist: boolean; hour: number; held: number }): number {
  if (o.held >= w.max) return 0;
  const x = w.bias + w.lively * o.lively + w.closeness * o.stage + (o.insist ? w.insist : 0) + (inHours(o.hour, w.nightHours) ? w.night : 0);
  return sigmoid(x) * w.decay ** o.held;
}

/** The goodbye count after something the owner said: back to full after a goodbye, else one less. */
export function nextByeTurns(now: number, isGoodbye: boolean, full: number): number {
  return isGoodbye ? full : Math.max(0, now - 1);
}

export class PresenceModule implements NimbiModule {
  readonly id = 'brain.presence';
  readonly configSection = 'presence';
  readonly provides = ['presence'];
  readonly needs = ['persona', 'talk', 'hearing', 'speech'];
  readonly wants = ['voice', 'memory', 'liveliness'];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly random: () => number;

  private readonly now: () => number;

  constructor(opts: { random?: () => number; now?: () => number } = {}) {
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(presenceConfigSchema, ctx.config, 'presence');
    if (cfg.stay === 'always' && !cfg.voiceChannelId) throw new Error('presence.stay = "always" needs presence.voiceChannelId');
    const { persona, lang } = ctx.services.get('persona');
    if (!persona.presence) throw new Error('the persona has no [presence], which leaving calls needs');
    const { byeNote, holdNote, hold: holdWeights } = persona.presence;
    if (!lang.phrases) throw new Error(`the language pack "${lang.code}" has no [phrases]`);
    const phrases = lang.phrases;
    const talk = ctx.services.get('talk');
    const hearing = ctx.services.get('hearing');
    const speech = ctx.services.get('speech');
    const voice = (): VoiceService | null => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const log = (m: string) => ctx.log.info(m);
    const rnd = this.random;
    const onCall = cfg.stay === 'called';

    const later = (f: () => void, ms: number) => {
      const t = setTimeout(() => {
        this.timers.delete(t);
        f();
      }, ms);
      t.unref?.();
      this.timers.add(t);
      return t;
    };
    const stopTimer = (t: ReturnType<typeof setTimeout> | null) => {
      if (t) {
        clearTimeout(t);
        this.timers.delete(t);
      }
      return null;
    };
    const st = {
      greet: null as ReturnType<typeof setTimeout> | null,
      bye: null as ReturnType<typeof setTimeout> | null,
      leave: null as ReturnType<typeof setTimeout> | null,
      /** The owner's lines still taken as maybe goodbye. */
      byeTurns: 0,
      /** Times she held them back in this goodbye. */
      held: 0,
      /** What the dice said for the reply to the last maybe-goodbye. */
      holding: false,
      /** Something was said since start (then a call from before the restart is not ended). */
      heardSinceStart: false,
    };
    const joined = () => voice()?.channelId ?? null;
    /** The call she is in, or (staying) the one she will be in. */
    const here = () => joined() ?? (onCall ? null : cfg.voiceChannelId);
    const ownerInCall = () => {
      const ch = voice()?.ownerChannel() ?? null;
      return ch !== null && ch === here();
    };
    const quiet = () => !hearing.speaking && !talk.busy && !speech.playing;

    // a marker that she is in a call: after a restart she joins again only if she was in one (2026-11-20)
    const marker = join(ctx.dataDir, 'in-call.json');
    const writeMarker = (channelId: string) => {
      try {
        writeFileSync(marker, JSON.stringify({ channelId, at: Date.now() }));
      } catch {
        // without it she only does not rejoin after a restart
      }
    };
    const readMarker = (): string | null => {
      try {
        return existsSync(marker) ? ((JSON.parse(readFileSync(marker, 'utf8')) as { channelId?: string }).channelId ?? null) : null;
      } catch {
        return null;
      }
    };
    const clearMarker = () => rmSync(marker, { force: true });

    const endCall = (why: string, reason: CallEndReason) => {
      talk.forget();
      log(`${why}: the call is over`);
      ctx.bus.emit('brain.call-ended', { why, reason });
    };
    const cancelGreeting = () => {
      st.greet = stopTimer(st.greet);
    };
    const cancelBye = () => {
      st.bye = stopTimer(st.bye);
    };
    const scheduleGreeting = (why: string) => {
      cancelGreeting();
      if (!cfg.greetOnJoin) return;
      const [lo, hi] = rnd() < cfg.greetNowChance ? [1, 3] : cfg.greetDelaySec;
      const sec = lo + rnd() * (hi - lo);
      log(`  ${why}; greeting in ${Math.round(sec)} s (not if they speak first)`);
      st.greet = later(() => {
        st.greet = null;
        if (joined() === null || !quiet()) return;
        if (talk.speakUp('greet')) log('  greeting');
      }, sec * 1000);
    };
    /** She was called in: a word once she is in (the same wait as a greeting; not if they speak first). */
    const scheduleArrive = () => {
      cancelGreeting();
      st.greet = later(() => {
        st.greet = null;
        if (joined() === null || !quiet()) return;
        if (talk.speakUp('arrive')) log('  called in, so saying a word');
      }, 1200);
    };
    /** Cleans up after leaving (asked here, or removed by someone). */
    const left = (why: string, reason: CallEndReason) => {
      st.byeTurns = 0;
      st.held = 0;
      st.holding = false;
      cancelBye();
      cancelGreeting();
      st.leave = stopTimer(st.leave);
      talk.interrupt();
      speech.clear();
      clearMarker();
      endCall(why, reason);
    };
    const leave = (why: string, reason: CallEndReason = 'asked') => {
      const v = voice();
      if (!v || v.channelId === null) return;
      v.leave();
      log(`left the call (${why})`);
      left(why, reason);
    };
    const joinCall = async (channelId: string, why: string, o: { arrive?: boolean } = {}) => {
      const v = voice();
      if (!v) return false;
      if (v.channelId === channelId) return true;
      log(`joining the call (${why})`);
      if (!(await v.join(channelId))) return false;
      if (onCall) writeMarker(channelId);
      if (o.arrive) scheduleArrive();
      return true;
    };
    const startLeaveTimer = (atStartup = false) => {
      if (st.leave) return;
      st.leave = later(() => {
        st.leave = null;
        // check again just before (right after start, someone there can look absent)
        if (ownerInCall()) return;
        // at startup this is for a call that ended while she was stopped; talk since then keeps it going
        if (atStartup && st.heardSinceStart) return;
        if (onCall && joined() !== null) leave('the owner left the call', 'owner-left');
        else endCall('the owner left the call', 'owner-left');
      }, cfg.endCallAfterLeaveSeconds * 1000);
    };

    // a possible goodbye: the dice say whether she holds them back this time; the reply is told which
    talk.addContext(() => (joined() !== null && st.byeTurns > 0 ? { note: st.holding ? holdNote : byeNote } : undefined));
    const stage = () => (ctx.services.has('memory') ? ctx.services.get('memory').stageIndex() : 0);
    const lively = () => (ctx.services.has('liveliness') ? ctx.services.get('liveliness').value : 0);
    ctx.bus.on('brain.heard', (e) => {
      st.heardSinceStart = true;
      if (e.via === 'text') {
        cancelGreeting();
        cancelBye();
      }
      if (e.kind !== 'turn') return;
      st.byeTurns = nextByeTurns(st.byeTurns, isFarewell(e.text, phrases), cfg.byeTurns);
      if (st.byeTurns === 0) {
        st.held = 0;
        st.holding = false;
        return;
      }
      if (joined() === null) return;
      const o = { lively: lively(), stage: stage(), insist: !!phrases.insist && new RegExp(phrases.insist, 'iu').test(e.text), hour: new Date(this.now()).getHours(), held: st.held };
      const p = holdChance(holdWeights, o);
      st.holding = rnd() < p;
      log(`  maybe goodbye: lively ${o.lively.toFixed(2)}, closeness ${o.stage}${o.insist ? ', insisting' : ''}, held ${o.held} -> hold ${Math.round(p * 100)}%: ${st.holding ? 'holding them back' : 'letting them go'}`);
    });
    ctx.bus.on('brain.said', (e) => {
      if (e.via !== 'voice' || e.proactive || st.byeTurns === 0 || joined() === null) return;
      if (e.act !== 'bye') {
        if (st.holding) st.held++;
        st.holding = false;
        return;
      }
      // she said goodbye: leave after a moment (not if they start talking in between)
      st.byeTurns = 0;
      st.held = 0;
      st.holding = false;
      cancelBye();
      log('  she said goodbye, so she leaves the call');
      st.bye = later(() => {
        st.bye = null;
        leave('she said goodbye', 'goodbye');
      }, 1500);
    });
    ctx.bus.on('hear.start', () => {
      cancelBye();
      cancelGreeting();
    });
    ctx.bus.on('voice.left', ({ reason }) => {
      if (reason === 'removed') left('removed from the call', 'removed');
    });
    ctx.bus.on('voice.owner', ({ from, to }) => {
      const h = here();
      if (!h) return; // not in a call (waiting to be called)
      const wasIn = from === h;
      const isIn = to === h;
      if (wasIn && !isIn && to && onCall) void joinCall(to, 'the owner moved to another call, so she follows');
      else if (wasIn && !isIn) {
        startLeaveTimer();
        cancelGreeting();
      } else if (isIn && st.leave) st.leave = stopTimer(st.leave);
      else if (isIn && !wasIn) scheduleGreeting('the owner joined the call');
    });
    // at start (once every module runs, so the voice driver knows who is where)
    ctx.bus.on('kernel.started', async () => {
      if (!voice()) return;
      if (onCall) {
        const ch = voice()!.ownerChannel();
        const was = readMarker();
        if (ch && was === ch) await joinCall(ch, 'she was in this call before the restart and the owner is there');
        else {
          log('not in a call until invited');
          if (was) {
            clearMarker();
            startLeaveTimer(true); // a call that ended while she was stopped
          }
        }
        return;
      }
      if (!ownerInCall()) {
        log(`the owner is not in the call; if they do not come within ${cfg.endCallAfterLeaveSeconds} s, the last call is over`);
        startLeaveTimer(true);
      }
      if (!(await joinCall(cfg.voiceChannelId, 'started'))) return;
      if (ownerInCall()) scheduleGreeting('the owner was in the call at start');
    });

    const service: PresenceService = {
      joinOwner: async (why, o = {}) => {
        const ch = voice()?.ownerChannel() ?? null;
        if (!ch) return false;
        return joinCall(ch, why, o);
      },
      leave: (why) => leave(why),
    };
    ctx.services.provide('presence', service);

    ctx.commands.register({
      name: 'join',
      summary: 'join the call the owner is in (as when invited)',
      permission: 'control',
      run: async ({ out }) => {
        if (!voice()?.ownerChannel()) throw new Error('the owner is not in a call');
        // like being called in, she says a word once in (2026-11-22: silent after /join)
        if (!(await service.joinOwner('the join command', { arrive: true }))) throw new Error('could not join the call');
        out('joined');
      },
    });
    ctx.commands.register({
      name: 'leave',
      summary: 'leave the call (as after a goodbye; the call is over)',
      permission: 'control',
      run: ({ out }) => {
        if (joined() === null) throw new Error('not in a call');
        leave('the leave command');
        out('left');
      },
    });
    ctx.commands.register({
      name: 'greet',
      summary: 'greet as when the owner joins (at once or after a while)',
      permission: 'control',
      run: ({ out }) => {
        scheduleGreeting('the greet command');
        out('greeting soon');
      },
    });
    ctx.commands.register({
      name: 'end',
      summary: 'end the call now (as when the owner leaves: memory and the diary)',
      permission: 'control',
      run: ({ out }) => {
        endCall('the end command', 'asked');
        out('ended');
      },
    });
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
