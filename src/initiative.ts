/**
 * Initiative: speaking first in a call when the owner has been quiet.
 *
 * After each reply, a timer by the wait the reply header chose (short, normal, long; none: do not), shorter
 * when the talk is lively. When it runs out and nobody is talking, a judge (the persona's texts.speak-judge) says
 * how natural speaking first is now; with how lively the talk is, closeness, thin answers and unanswered tries
 * that becomes the chance (persona [initiative.chance]). Not now: ask again when the silence has doubled (at
 * most 5 minutes on).
 * - No answer to speaking first: she does not chase (next time after they speak), and the next wait doubles.
 * - At least minGapSec between two times she speaks first.
 * - After a goodbye from the owner, not until they speak again. Not in an empty call, not while they type.
 * - Thin answers (backchannels only, short sounds, silence) in a row: the more, the likelier the reply is told so.
 */
import { join } from 'node:path';
import { parseSection, z, type LlmProvider, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import type { Lang } from './lang.ts';
import type { Persona } from './persona.ts';
import { sigmoid } from './liveliness.ts';
import { fill } from './text.ts';
import { modelFor } from './model.ts';

export const initiativeConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Waits for the header's short, normal and long (seconds). */
    shortSec: z.number().positive().default(5),
    normalSec: z.number().positive().default(10),
    longSec: z.number().positive().default(25),
    /** Never exactly the same wait: up to this share more or less. */
    jitter: z.number().min(0).max(0.9).default(0.25),
    /** Shortest time between two times she speaks first (seconds). */
    minGapSec: z.number().nonnegative().default(30),
  })
  .strict();
export type InitiativeConfig = z.output<typeof initiativeConfigSchema>;

type InitiativeText = NonNullable<Persona['initiative']>;
type InitiativeChance = InitiativeText['chance'];

/** The chance to speak first now. score: the judge's 0 to 100 (null: not counted). */
export function speakChance(w: InitiativeChance, o: { lively: number; stage: number; weak: number; ignored: number; score: number | null }): number {
  const judge = o.score === null ? 0 : w.judge * (o.score / 100 - 0.5);
  return sigmoid(w.bias + w.lively * o.lively + w.closeness * o.stage + w.weak * o.weak + w.ignored * o.ignored + judge);
}

/** The chance to check on them now (are you listening, what did you think, can you hear me). */
export function checkChance(w: InitiativeChance, o: { stage: number; quietSec: number; ignored: number; unheard: boolean; asked?: boolean }): number {
  const c = w.check;
  return sigmoid(c.bias + c.closeness * o.stage + c.wait * (1 - Math.exp(-o.quietSec / c.waitSec)) + c.ignored * o.ignored + (o.unheard ? c.unheard : 0) + (o.asked ? c.asked : 0));
}

/** The chance to mutter to herself now (a line that asks for no answer). */
export function mutterChance(w: InitiativeChance, o: { quietSec: number; lively: number; asked: boolean }): number {
  const m = w.mutter;
  return sigmoid(m.bias + m.wait * (1 - Math.exp(-o.quietSec / m.waitSec)) + m.lively * o.lively + (o.asked ? m.asked : 0));
}

/** The middle of their last times to answer (seconds), or null with fewer than three. */
export function usualPace(samples: readonly number[]): number | null {
  if (samples.length < 3) return null;
  const a = [...samples].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)]!;
}

/**
 * How long to wait before following up her question (seconds). Their usual time to answer a question of hers, counted
 * from the question (not from a follow-up), × pursueAsked; before three of those, their usual time to answer × pursue.
 */
export function pursueWait(w: InitiativeChance, asked: readonly number[], all: readonly number[]): number {
  const a = usualPace(asked);
  const sec = a !== null ? a * w.pursueAsked : (usualPace(all) ?? w.pursueSec[0]) * w.pursue;
  return Math.min(w.pursueSec[1], Math.max(w.pursueSec[0], sec));
}

/** The chance the reply is told the owner's answers are thin. */
export const weakChance = (w: InitiativeChance, weak: number) => (weak > 0 ? 1 - Math.exp(-weak / w.weakScale) : 0);

/** How she speaks first this time, chosen by weight (other weights when the owner's answers are thin). */
export function proactiveStyle(t: InitiativeText, weak: boolean, rnd: () => number = Math.random): { text: string; note: string; useTopics: boolean } {
  const w = (s: InitiativeText['styles'][number]) => (weak ? s.weakWeight : s.weight);
  let r = rnd() * t.styles.reduce((n, s) => n + w(s), 0);
  const s = t.styles.find((x) => (r -= w(x)) < 0) ?? t.styles.at(-1)!;
  return { text: s.text, note: fill(t.styleNote, { style: s.text }), useTopics: s.topics };
}

/**
 * How natural it is to speak now (0 to 100), by a judge in the persona: speak-judge (speaking first in a call)
 * or follow-judge (one more message in text). null when the answer has no number.
 */
export async function speakScore(
  llm: Pick<LlmProvider, 'stream'>,
  persona: Persona,
  lines: readonly { role: 'user' | 'assistant'; text: string }[],
  hint: string,
  signal?: AbortSignal,
  judgeName: 'speak-judge' | 'follow-judge' = 'speak-judge',
): Promise<number | null> {
  const t = persona.initiative!;
  const judge = persona.texts[judgeName];
  if (judge === undefined) throw new Error(`the persona has no texts.${judgeName}`);
  const text =
    lines
      .slice(-8)
      .map((l) => fill(t.judgeLine, { who: l.role === 'user' ? t.judgeUser : t.judgeSelf, text: l.text }))
      .join('\n') + (hint ? `\n${hint}` : '');
  let out = '';
  for await (const c of llm.stream({ system: [{ text: judge, stable: true }], messages: [{ role: 'user', text }], maxOutputTokens: 8, signal })) out += c;
  const n = Number(out.match(/\d+/)?.[0] ?? NaN);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

type Phrases = NonNullable<Lang['phrases']>;

/** Characters of content left after set phrases (greetings, backchannels) and marks. */
export function contentAfterSmallTalk(text: string, p: Phrases): number {
  return [...text.replace(new RegExp(p.smallTalk, 'giu'), '').replace(new RegExp(p.smallTalkStrip, 'gu'), '')].length;
}

export const isFarewell = (text: string, p: Phrases) => new RegExp(p.farewell, 'iu').test(text);

export class InitiativeModule implements NimbiModule {
  readonly id = 'brain.initiative';
  readonly configSection = 'initiative';
  readonly provides = [];
  // speaking first is aloud: without the conversation (talk), speech or the language model it is off and the
  // module does nothing; without hearing she does not wait for others to stop
  readonly wants = ['persona', 'talk', 'hearing', 'speech', 'llm', 'voice', 'memory', 'liveliness'];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly random: () => number;

  constructor(opts: { random?: () => number } = {}) {
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(initiativeConfigSchema, ctx.config, 'initiative');
    const off = [...['talk', 'speech'].filter((s) => !ctx.services.has(s as 'talk')), ...(modelFor(ctx.services, 'dialogue') ? [] : ['language model'])];
    if (off.length) {
      ctx.log.info(`speaking first is off: no ${off.join(', ')}`);
      return;
    }
    const { persona, lang } = ctx.services.get('persona');
    const text = persona.initiative;
    const phrases = lang.phrases;
    if (!text) throw new Error('the persona has no [initiative], which speaking first needs');
    if (!phrases) throw new Error(`the language pack "${lang.code}" has no [phrases], which speaking first needs`);
    const talk = ctx.services.get('talk');
    const hearing = ctx.services.has('hearing') ? ctx.services.get('hearing') : null;
    const speech = ctx.services.get('speech');
    // judges whether speaking now would be natural ([llm] jobs: judge)
    const llm = modelFor(ctx.services, 'judge')!;
    const voice = () => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const rnd = this.random;
    const log = (m: string) => ctx.log.info(m);

    const pro = {
      /** Bumped whenever the wait is cancelled (a judgement in flight is then not used). */
      seq: 0,
      /** Judgements during this silence. */
      judged: 0,
      /** The wait the last reply's header chose. */
      wait: undefined as string | undefined,
      lastAt: 0,
      /** She spoke first and the owner has not said anything since. */
      spokeUp: false,
      /** Times in a row she spoke first and got no answer. */
      ignored: 0,
      /** Lines she spoke first in a row with no answer, mutters too (she stops at maxUnanswered). */
      unanswered: 0,
      /** Thin answers in a row. */
      weak: 0,
      /** What the dice said for that many thin answers (rolled once each time the count changes). */
      weakRolled: { at: 0, on: false },
      /** The last thing the owner said came as text (then she may speak even if they are not in the call). */
      lastText: false,
      /** The owner said goodbye: not until they speak again. */
      farewell: false,
      /** She just greeted (or said a word on being called in): the next time she speaks first, soon, with a topic. */
      greeted: false,
      /** Nothing at all was heard since her greeting (not a sound, from anyone). */
      unheard: false,
      /** This time she speaks first to check on them: can they hear her, are they listening, or her question waits. */
      checking: false as false | 'heard' | 'listening' | 'asked',
      /** This time she mutters to herself (no answer expected, so none is not counted as ignored). */
      muttering: false,
      /** The last time she spoke first, she muttered. */
      muttered: false,
      /** Her last line was a question, and nothing has come back yet. */
      asked: false,
      /** When her last line ended (to learn how long the owner takes to answer). */
      saidAt: 0,
      /** When her question ended; kept through her follow-ups, until they speak. */
      askedAt: 0,
      typingAt: 0,
    };
    // the owner's pace: how long they usually take to answer her (seconds; the last nine, kept in state.db)
    const keptPace = ctx.state.adopt<unknown>('pace', join(ctx.dataDir, 'pace.json'));
    let pace: number[] = Array.isArray(keptPace) ? keptPace.filter((x): x is number => typeof x === 'number') : [];
    const addPace = (sec: number) => {
      pace = [...pace, Math.round(sec * 10) / 10].slice(-9);
      try {
        ctx.state.set('pace', pace);
      } catch {
        // without it the pace is only learned again
      }
    };
    // how long they take to answer her questions, from the question even when she followed up (the last nine)
    const keptAsked = ctx.state.get<unknown>('askedPace');
    let askedPace: number[] = Array.isArray(keptAsked) ? keptAsked.filter((x): x is number => typeof x === 'number') : [];
    const addAsked = (sec: number) => {
      askedPace = [...askedPace, Math.round(sec * 10) / 10].slice(-9);
      try {
        ctx.state.set('askedPace', askedPace);
      } catch {
        // learned again
      }
    };
    const question = phrases.question ? new RegExp(`(?:${phrases.question})\\s*$`, 'u') : null;
    const w = text.chance;
    const lively = () => (ctx.services.has('liveliness') ? ctx.services.get('liveliness').value : 0);
    const stage = () => (ctx.services.has('memory') ? ctx.services.get('memory').stageIndex() : 0);
    const weakNow = () => {
      if (pro.weakRolled.at !== pro.weak) pro.weakRolled = { at: pro.weak, on: rnd() < weakChance(w, pro.weak) };
      return pro.weakRolled.on;
    };
    const set = (f: () => void, ms: number) => {
      this.timer = setTimeout(f, ms);
      this.timer.unref?.();
    };
    const cancel = () => {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      pro.seq++;
    };
    const joined = () => voice()?.channelId ?? null;
    const ownerHere = () => {
      const v = voice();
      return !!v && v.channelId !== null && v.ownerChannel() === v.channelId;
    };
    const someoneTalking = () => !!hearing?.speaking || talk.busy || speech.playing;

    const schedule = () => {
      cancel();
      if (!cfg.enabled || pro.wait === 'none' || pro.farewell) return;
      const base = { short: cfg.shortSec, normal: cfg.normalSec, long: cfg.longSec }[pro.wait ?? 'normal'] ?? cfg.normalSec;
      const usual = usualPace(pace);
      const jit = 1 + (rnd() * 2 - 1) * cfg.jitter;
      // her question waits: soon, by their usual time to answer (2026-11-26, the owner: real people follow up in seconds)
      // otherwise the header's wait, never shorter than their pace allows (someone who takes their time is not rushed),
      // and longer the closer they are: with someone close, silence is fine
      const sec = pro.asked
        ? pursueWait(w, askedPace, pace) * jit
        : Math.max(base * Math.max(0.2, w.waitBase - lively()), (usual ?? 0) * w.pace) * (1 + w.comfort * stage()) * 2 ** Math.min(pro.ignored, 3) * jit;
      pro.judged = 0;
      set(() => fire(sec), sec * 1000);
    };
    /** Look again when they have been quiet for waited seconds (now: how long so far). */
    const recheck = (waited: number, now: number) => set(() => fire(waited), Math.max(0, waited - now) * 1000);
    const fire = (waited: number) => {
      this.timer = null;
      if (someoneTalking()) return; // decided again after the next reply
      if (joined() === null) return; // not in a call (no speaking first by text here)
      if (!pro.lastText && !ownerHere()) return; // nobody to talk to
      // the owner is typing (2026-11-21: she spoke up while they typed): look again a little later
      if (Date.now() - pro.typingAt < 10_000) return recheck(waited + 8, waited);
      if (!pro.judged) {
        // nothing came after her line (counted once per silence)
        pro.weak++;
        if (ctx.services.has('liveliness')) ctx.services.get('liveliness').silence();
      }
      if (pro.spokeUp) {
        // she spoke first and got no answer: she may again, but later each time (the wait doubles per unanswered
        // line, up to 8 times) and less likely (the chances' `ignored`), and not after maxUnanswered lines in a
        // row (2026-11-29, the owner: one unanswered line left her silent for good). A mutter asked for no answer.
        if (!pro.muttered) pro.ignored++;
        pro.unanswered++;
        pro.spokeUp = false;
        if (pro.unanswered >= w.maxUnanswered) {
          log(`  spoke first and got no answer ${pro.unanswered} times in a row, so quiet until they speak (waited ${Math.round(waited)} s)`);
          return;
        }
        log(`  spoke first and got no answer (waited ${Math.round(waited)} s${pro.muttered ? '; she only muttered, so not counted as ignored' : ''}); waiting longer before the next`);
        return schedule();
      }
      const gap = cfg.minGapSec * 1000 - (Date.now() - pro.lastAt);
      if (gap > 0) return set(() => fire(waited + gap / 1000), gap);
      void judge(waited);
    };
    const judge = async (waited: number) => {
      const seq = pro.seq;
      const hint = fill(text.judgeHint, { sec: Math.round(waited), ignored: pro.ignored ? text.judgeIgnored : '' });
      const score = await speakScore(llm, persona, talk.lines, hint).catch(() => null);
      // while judging: they spoke, a reply started, or she left the call
      if (seq !== pro.seq || someoneTalking() || joined() === null) return;
      pro.judged++;
      const o = { lively: lively(), stage: stage(), weak: pro.weak, ignored: pro.ignored, score };
      // two ways, each its own chance (2026-11-26, the owner): checking on them (likelier the less close and the
      // longer the silence), or a topic (likelier the closer). One die: below check, a check; else a topic by its share.
      const unheard = pro.greeted && pro.unheard;
      const asked = pro.asked && !unheard;
      const pc = text.checkNote || text.checkInNote ? checkChance(w, { stage: o.stage, quietSec: waited, ignored: o.ignored, unheard, asked }) : 0;
      const pm = text.mutterNote ? mutterChance(w, { quietSec: waited, lively: o.lively, asked }) : 0;
      const pt = speakChance(w, o);
      const usual = usualPace(pace);
      const why = `the moment ${score ?? 'unknown'}/100, lively ${o.lively.toFixed(2)}, closeness ${o.stage}, thin ${o.weak}, unanswered ${o.ignored}${unheard ? ', nothing back since her greeting' : asked ? ', her question waits' : ''}${usual !== null ? `, they usually answer in ${usual} s` : ''} -> check ${Math.round(pc * 100)}%, mutter ${Math.round(pm * 100)}%, topic ${Math.round(pt * 100)}%`;
      // one die: a check, else a mutter, else a topic, each by its chance of what is left
      const die = rnd();
      const how: 'check' | 'mutter' | 'topic' | null = die < pc ? 'check' : die < pc + (1 - pc) * pm ? 'mutter' : die < pc + (1 - pc) * pm + (1 - pc) * (1 - pm) * pt ? 'topic' : null;
      if (!how) {
        const next = Math.min(waited * 1.5, waited + 120);
        log(`  not speaking first yet (quiet ${Math.round(waited)} s; ${why}; looking again at ${Math.round(next)} s)`);
        return recheck(next, waited);
      }
      pro.checking = how === 'check' ? (unheard ? 'heard' : asked ? 'asked' : 'listening') : false;
      pro.muttering = how === 'mutter';
      if (!talk.speakUp()) {
        pro.checking = false;
        pro.muttering = false;
        return;
      }
      pro.lastAt = Date.now();
      pro.spokeUp = true;
      pro.muttered = how === 'mutter';
      pro.unheard = false;
      pro.asked = false;
      log(`  speaking first: ${how === 'check' ? (unheard ? 'checking they can hear her' : asked ? 'following up her question' : 'checking on them') : how === 'mutter' ? 'muttering to herself' : 'a topic'} (quiet ${Math.round(waited)} s; wait ${pro.wait ?? 'normal'}; ${why}${weakNow() ? '; thin answers' : ''})`);
    };

    /** Topic candidates from memory (empty without it). */
    const topics = () => (ctx.services.has('memory') ? ctx.services.get('memory').topics() : '') || undefined;
    // what goes with speaking first: how to speak this time, and whether the answers have been thin
    talk.addProactiveContext((kind) => {
      // a greeting or a word on being called in: right after it she soon brings something up (2026-11-25, the owner)
      if (kind === 'greet' || kind === 'arrive') {
        pro.greeted = true;
        pro.unheard = true;
        return undefined;
      }
      if (kind !== 'silence') return undefined;
      if (pro.checking) {
        const c = pro.checking;
        pro.checking = false;
        pro.greeted = false;
        const note = c === 'heard' ? text.checkNote : c === 'asked' ? text.pursueNote : text.checkInNote;
        return { note: note || text.checkInNote || text.checkNote };
      }
      if (pro.muttering) {
        pro.muttering = false;
        return { note: text.mutterNote };
      }
      if (pro.greeted) {
        pro.greeted = false;
        log('  speaking first right after the greeting: with a topic about them');
        return { note: text.afterGreetNote, topics: topics() };
      }
      const style = proactiveStyle(text, weakNow(), rnd);
      log(`  how she speaks first: ${style.text}`);
      return { note: `${weakNow() ? text.weakNote : ''}${style.note}`, topics: style.useTopics ? topics() : undefined };
    });
    // and with a reply: whether the answers have been thin, and then topic candidates, to change the subject (2026-11-19)
    talk.addContext(() => (weakNow() ? { note: text.weakNote, topics: topics() } : undefined));

    ctx.bus.on('brain.said', (e) => {
      if (e.via !== 'voice') return; // text has its own follow-up
      // speaking first, she chose to say nothing (silent): she did not speak, so nothing goes unanswered
      // (2026-11-29, the owner: two silent mutters in a row made the waits longer and longer)
      if (e.proactive && !e.said.trim() && pro.spokeUp) {
        pro.spokeUp = false;
        pro.muttered = false;
        log('  she chose to say nothing, so it is not counted as speaking first');
      }
      pro.asked = !!question && !!e.said.trim() && question.test(e.said.trim());
      // 2026-11-28, the owner: counted from the question, so a follow-up too soon does not make the next one sooner
      if (pro.asked && !pro.askedAt) pro.askedAt = Date.now();
      pro.saidAt = e.said.trim() ? Date.now() : 0;
      // right after a greeting: soon (they may answer first; then it is a normal reply)
      pro.wait = pro.greeted && e.proactive ? 'short' : e.wait;
      schedule();
    });
    ctx.bus.on('brain.heard', (e) => {
      pro.unheard = false;
      pro.asked = false;
      if (e.kind !== 'dropped') pro.muttered = false;
      if (e.via === 'text') cancel();
      if (e.kind === 'turn' || e.kind === 'backchannel' || e.kind === 'dropped') {
        pro.lastText = e.via === 'text';
        if (e.kind === 'turn') pro.farewell = isFarewell(e.text, phrases);
        if (e.kind !== 'dropped') {
          pro.spokeUp = false;
          pro.ignored = 0;
          pro.unanswered = 0;
        }
        // backchannels only, dropped short sounds, and short answers ("そう", "まあね") are thin; laughter is not
        if ((e.kind === 'turn' && contentAfterSmallTalk(e.text, phrases) >= 4) || e.laughed) pro.weak = 0;
        else pro.weak++;
      }
      // nothing to answer (a short sound, a backchannel while she talked): get ready to speak first again
      if (!talk.busy) schedule();
    });
    ctx.bus.on('hear.start', () => {
      pro.unheard = false;
      pro.asked = false;
      // how long they took to start answering her (within 20 s: longer is not an answer to her line)
      if (pro.saidAt) {
        const sec = (Date.now() - pro.saidAt) / 1000;
        if (sec >= 0.2 && sec <= 20) addPace(sec);
        pro.saidAt = 0;
      }
      if (pro.askedAt) {
        const sec = (Date.now() - pro.askedAt) / 1000;
        if (sec >= 0.2 && sec <= 30) addAsked(sec);
        pro.askedAt = 0;
      }
      cancel();
    });
    // someone else talking in the call: not now; when they finish, the silence is counted again
    ctx.bus.on('hear.other-start', () => {
      pro.unheard = false;
      cancel();
    });
    ctx.bus.on('hear.other', () => {
      if (!talk.busy) schedule();
    });
    // a goodbye is over with the call: in the next one she may speak first again (2026-11-25: silent after /join)
    const callOver = () => {
      cancel();
      pro.askedAt = 0;
      pro.farewell = false;
      pro.spokeUp = false;
      pro.ignored = 0;
      pro.unanswered = 0;
      pro.weak = 0;
    };
    ctx.bus.on('voice.left', callOver);
    ctx.bus.on('voice.joined', () => {
      pro.farewell = false;
    });
    ctx.bus.on('text.typing', ({ from }) => {
      if (from && !from.owner) return;
      pro.typingAt = Date.now();
    });
  }

  async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
