/**
 * Speaking first by DM (2026-11-20, the owner's idea). Never on a fixed schedule (machine-like, annoying): only
 * with a reason, within limits. Reasons: they have not talked for a while (days per closeness stage), or a story
 * still going on.
 * No chasing: without an answer the next wait doubles, and each unanswered one in a row makes sending less
 * likely (dmChance, persona [dm.chance]). Whether to send is decided by code alone (no model); only when sending does the
 * reply model write the text (and it may still choose not to).
 */
import { join } from 'node:path';
import { parseSection, z, type KeptState, type ModuleContext, type NimbiModule, type TextService } from '@arklight/nimbi-kernel';
import type { ReplyContext } from './dialogue/dialogue.ts';
import { topicNotebook } from './memory/recall.ts';
import type { Persona } from './persona.ts';
import { fill } from './text.ts';
import { pause, replyText, typingMs } from './textTalk.ts';

const perStage = z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]);

export const dmConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** How often (minutes) code checks for a reason to send (no model). */
    checkMinutes: z.number().positive().default(60),
    /** Even with a reason, the chance to send at one check (so the time varies); dmChance scales it. */
    chance: z.number().min(0).max(1).default(0.35),
    /** Per closeness stage (wary, acquainted, friends, family), how many a day. 0: none (wary is shy and does not write first). */
    maxPerDay: perStage.default([0, 1, 1, 2]),
    /** After this many days without talking, that is a reason. 0: never a reason. */
    absentDays: perStage.default([0, 7, 4, 2]),
    /** A story going on is a reason only this many hours after they last talked. */
    openAfterHours: z.number().nonnegative().default(12),
    /** Nothing for this many hours after they last talked. */
    afterTalkHours: z.number().nonnegative().default(3),
    /** The shortest time (hours) between two; doubled for each unanswered one. */
    gapHours: z.number().nonnegative().default(20),
    /** Hours to send nothing [from, to] (0 to 24; from > to goes over midnight). */
    quietHours: z.tuple([z.number().min(0).max(24), z.number().min(0).max(24)]).default([0, 9]),
  })
  .strict();
export type DmConfig = z.output<typeof dmConfigSchema>;

/** What was sent (kept in a file, so it goes on after a restart). */
export type DmState = {
  /** When she sent (newest first, a few days). */
  sent: number[];
  /** How many in a row went unanswered. */
  ignored: number;
  /** The send time counted as unanswered (so one DM is not counted twice). */
  countedAt: number | null;
  /** When the model chose not to send (so it is not asked again right away). */
  skippedAt: number | null;
};

export const EMPTY_DM_STATE: DmState = { sent: [], ignored: 0, countedAt: null, skippedAt: null };

/** Kept in state.db (taken over from dm-state.json once). */
export function loadDmState(state: KeptState, oldFile: string): DmState {
  try {
    const j = state.adopt<Partial<DmState>>('dm', oldFile);
    if (!j || typeof j !== 'object') return { ...EMPTY_DM_STATE };
    return { ...EMPTY_DM_STATE, ...j, sent: Array.isArray(j.sent) ? j.sent.filter((t) => typeof t === 'number') : [] };
  } catch {
    return { ...EMPTY_DM_STATE };
  }
}

export function saveDmState(state: KeptState, s: DmState): void {
  state.set('dm', s);
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Whether they answered. If they spoke after her last DM, they did (back to 0). Twelve hours after sending
 * without a word from them, it counts once as unanswered.
 */
export function updateIgnored(s: DmState, lastUserAt: number | null, now: number): DmState {
  const last = s.sent[0];
  if (last === undefined) return s;
  if (lastUserAt !== null && lastUserAt > last) return s.ignored || s.countedAt ? { ...s, ignored: 0, countedAt: null } : s;
  if (s.countedAt !== last && now - last >= 12 * HOUR) return { ...s, ignored: s.ignored + 1, countedAt: last };
  return s;
}

export type DmReason = { kind: 'absent'; days: number } | { kind: 'open' };
export type DmDecision = { ok: true; reason: DmReason } | { ok: false; why: string };

/** Whether an hour is in the quiet hours. from > to goes over midnight. */
export function inQuietHours(hour: number, [from, to]: [number, number]): boolean {
  if (from === to) return false;
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}

/** Whether to send now, and why (code only). */
export function decideDm(o: {
  now: number;
  /** The hour now (0 to 23, local). */
  hour: number;
  /** The closeness stage (0 wary .. 3 family). */
  stage: number;
  /** When the owner last spoke (aloud or in text; null if never). */
  lastUserAt: number | null;
  /** The owner is in a call now. */
  ownerInVoice: boolean;
  /** How many stories are going on. */
  openTopics: number;
  state: DmState;
  policy: DmConfig;
  /** Local midnight today. */
  dayStart: number;
}): DmDecision {
  const p = o.policy;
  const i = o.stage;
  const max = p.maxPerDay[i] ?? 0;
  if (max <= 0) return { ok: false, why: `none at closeness stage ${i}` };
  if (o.lastUserAt === null) return { ok: false, why: 'they have never talked' };
  if (inQuietHours(o.hour, p.quietHours)) return { ok: false, why: 'quiet hours' };
  if (o.ownerInVoice) return { ok: false, why: 'the owner is in a call' };
  const since = o.now - o.lastUserAt;
  if (since < p.afterTalkHours * HOUR) return { ok: false, why: 'they talked a short while ago' };
  if (o.state.sent.filter((t) => t >= o.dayStart).length >= max) return { ok: false, why: 'already sent today' };
  const last = o.state.sent[0];
  if (last !== undefined && o.now - last < p.gapHours * HOUR * 2 ** o.state.ignored) return { ok: false, why: 'sent one a short while ago' };
  // she chose not to send: not asked again for a while (not calling the model every hour)
  if (o.state.skippedAt !== null && o.now - o.state.skippedAt < 6 * HOUR) return { ok: false, why: 'chose not to send a short while ago' };
  const days = since / DAY;
  const absent = p.absentDays[i] ?? 0;
  if (absent > 0 && days >= absent) return { ok: true, reason: { kind: 'absent', days } };
  if (o.openTopics > 0 && since >= p.openAfterHours * HOUR) return { ok: true, reason: { kind: 'open' } };
  return { ok: false, why: 'no reason to send' };
}

type DmChance = NonNullable<Persona['dm']>['chance'];

/** The chance to send at a check that has a reason. */
export function dmChance(base: number, w: DmChance, o: { stage: number; ignored: number; hoursSince: number }): number {
  return base * (w.stage[o.stage] ?? 0) * Math.exp(-w.ignored * o.ignored) * (1 - Math.exp(-o.hoursSince / w.hoursScale));
}

/** Records a send (keeping seven days). */
export function recordSent(s: DmState, now: number): DmState {
  return { ...s, sent: [now, ...s.sent.filter((t) => now - t < 7 * DAY)], skippedAt: null };
}

export type DmWords = NonNullable<Persona['dm']>;

/**
 * The reason and how to begin, for the reply model. The way to begin is picked by code each time (left to the
 * model, it was "are you up?" four times in four; 2026-11-20).
 */
export function reasonNote(t: DmWords, r: DmReason, rnd: () => number = Math.random): string {
  const why = r.kind === 'absent' ? fill(t.absent, { days: Math.max(1, Math.floor(r.days)) }) : t.open;
  const styles = r.kind === 'absent' ? t.absentStyles : t.openStyles;
  const style = styles[Math.floor(rnd() * styles.length)] ?? styles[0]!;
  return fill(t.note, { why, style });
}

export class DmModule implements NimbiModule {
  readonly id = 'brain.dm';
  readonly configSection = 'dm';
  readonly provides = [];
  readonly wants = ['persona', 'talk', 'memory', 'text', 'voice'];
  private readonly timers = new Set<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>();
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(opts: { now?: () => number; random?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(dmConfigSchema, ctx.config, 'dm');
    if (!ctx.services.has('talk') || !ctx.services.has('memory')) {
      ctx.log.info('writing first by DM is off: no conversation (talk) or memory');
      return;
    }
    const { persona } = ctx.services.get('persona');
    const t = persona.dm;
    if (!t) throw new Error('the persona has no [dm], which speaking first by DM needs');
    const talk = ctx.services.get('talk');
    // without a text driver (no Discord) nothing can be sent: dmcheck only tries, and no checks run by themselves
    const text: TextService | null = ctx.services.has('text') ? ctx.services.get('text') : null;
    const memory = ctx.services.get('memory');
    const voice = () => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const log = (m: string) => ctx.log.info(m);
    const now = this.now;
    const rnd = this.random;
    const statePath = join(ctx.dataDir, 'dm-state.json');
    const dialogue = talk.dialogue;

    const facts = () => {
      const store = memory.store;
      return {
        lastUserAt: memory.log?.lastSpokeBefore(memory.settings.ownerId, now() + 1, true) ?? null,
        stage: memory.stageIndex(),
        openTopics: store ? store.events({ openOnly: true, limit: 20 }).length : 0,
      };
    };
    const context = (reason: DmReason): ReplyContext => {
      // topic candidates for both reasons (so even "it has been a while" carries something)
      const topics = memory.store && memory.words ? topicNotebook(memory.words, memory.store, { now: now(), limit: 2, random: rnd }).text : '';
      return { memoryAt: 'system', diary: memory.diaryFor('') || undefined, relation: memory.closenessFor(''), note: reasonNote(t, reason, rnd), topics: topics || undefined };
    };
    /** "typing..." for as long as the text takes to type, then send. */
    const sendDm = async (s: string) => {
      const place = { kind: 'dm' } as const;
      if (!text) return;
      void text.typing(place).catch(() => {});
      const iv = setInterval(() => void text.typing(place).catch(() => {}), 8000);
      iv.unref?.();
      try {
        await pause(typingMs(s, rnd));
      } finally {
        clearInterval(iv);
      }
      await text.send(place, s.slice(0, text.maxLength));
    };

    let checking = false;
    /** asked (--try), or no text driver: ignore the rules, have her write one and only show it (not sent, not recorded). */
    const check = async (asked = false): Promise<string> => {
      const tryOnly = asked || !text;
      if (checking) return 'already checking';
      if (ctx.services.has('sleep') && ctx.services.get('sleep').away) return 'she is in bed or asleep';
      checking = true;
      try {
        const at = now();
        const f = facts();
        let st = updateIgnored(loadDmState(ctx.state, statePath), f.lastUserAt, at);
        const d = new Date(at);
        const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        const ownerInVoice = (voice()?.ownerChannel() ?? null) !== null;
        const dec = decideDm({ now: at, hour: d.getHours(), stage: f.stage, lastUserAt: f.lastUserAt, ownerInVoice, openTopics: f.openTopics, state: st, policy: cfg, dayStart });
        if (!tryOnly) saveDmState(ctx.state, st);
        const reason: DmReason | null = dec.ok
          ? dec.reason
          : tryOnly
            ? f.openTopics
              ? { kind: 'open' }
              : { kind: 'absent', days: f.lastUserAt ? (at - f.lastUserAt) / DAY : 0 }
            : null;
        if (!reason) return `not sending: ${dec.ok ? '' : dec.why} (stage ${f.stage}, ${f.openTopics} stories going on, ${st.ignored} unanswered)`;
        if (!tryOnly) {
          const p = dmChance(cfg.chance, t.chance, { stage: f.stage, ignored: st.ignored, hoursSince: f.lastUserAt === null ? 0 : (at - f.lastUserAt) / HOUR });
          if (rnd() >= p) return `a reason to send, but not this time (${Math.round(p * 100)}%; stage ${f.stage}, ${st.ignored} unanswered)`;
        }
        log(`thinking of a DM (reason: ${reason.kind === 'absent' ? `${Math.floor(reason.days)} days without talking` : 'a story going on'}${tryOnly ? '; only trying, not sending' : ''})`);
        const r = await replyText(dialogue, '', { proactive: 'dm', context: context(reason) });
        const header = r.header?.found ? { move: r.header.move, mood: r.header.mood } : undefined;
        if (!r.text.trim()) {
          log('  chose not to send after all');
          if (!tryOnly) saveDmState(ctx.state, { ...st, skippedAt: at });
          return '';
        }
        if (tryOnly) {
          log(`her (a DM draft, ${header ? `${header.move}, ${header.mood}` : 'no header'}) "${r.text}"`);
          return '';
        }
        await sendDm(r.text);
        st = recordSent(st, at);
        saveDmState(ctx.state, st);
        const id = memory.said({ text: r.text, interrupted: false, header });
        dialogue.record({ user: '', assistant: r.text, cut: false, header: r.header }, { assistant: id });
        ctx.bus.emit('brain.said', { said: r.text, proactive: true, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(`her (sent a DM, ${header ? `${header.move}, ${header.mood}` : 'no header'}) "${r.text}"`);
        return '';
      } catch (e) {
        return `cannot send a DM: ${e instanceof Error ? e.message : String(e)}`;
      } finally {
        checking = false;
      }
    };

    ctx.commands.register({
      name: 'dmcheck',
      usage: 'dmcheck [--try]',
      summary: 'check now whether she would send a DM (--try: write one anyway and only show it)',
      permission: 'control',
      options: [{ name: 'try', summary: 'ignore the rules, write one and only show it (not sent)' }],
      run: async ({ opts, out }) => {
        const m = await check(opts.try === true);
        if (m) out(m);
      },
    });

    if (!text) return void ctx.log.info('dm: no text driver, so nothing is sent (dmcheck only tries)');
    if (!cfg.enabled) return;
    const tick = () => void check().then((m) => m.startsWith('cannot send a DM') && log(m));
    const iv = setInterval(tick, cfg.checkMinutes * 60_000);
    iv.unref?.();
    this.timers.add(iv);
    const first = setTimeout(tick, 120_000);
    first.unref?.();
    this.timers.add(first);
  }

  async stop(): Promise<void> {
    for (const h of this.timers) clearTimeout(h);
    this.timers.clear();
  }
}
