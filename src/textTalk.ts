/**
 * Talking in text (DMs and server channels, 2026-11-20). If the owner is in her call, she answers aloud;
 * otherwise in text, at a person's pace: a moment to read (the reply is made meanwhile), "typing..." for as
 * long as the text takes to type, then send. She may react with an emoji.
 * - A channel: she answers when mentioned, then for channelWindowMinutes to everything the owner says there.
 * - A new message while she is still typing: both are answered as one.
 * - An invitation to a call: the reply decides (join in the header), she joins the owner's call.
 * - The owner stops answering: after the header's wait, a judge (texts.follow-judge) scores whether one more
 *   message is natural; at most one, then she waits for them. Not sooner than 1.5 times their usual pace.
 * - Anyone in the server (as far as the driver lets them through; 2026-11-25): a DM with someone, and a
 *   channel, are conversations of their own (the owner's DMs share the call's). Lines of people other than the
 *   owner are marked with their name. Each of them gets at most perDay replies a day; from windDownFrom on she
 *   tends to wind the talk down (a note, more likely the nearer the limit), past it she does not answer.
 * - One message is short; right after it, dice decide whether she writes one more, made anew (moreChance:
 *   less likely with each in a row), as people write in bursts (2026-11-25, the owner's idea). A message
 *   from the owner stops the burst.
 */
import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule, type TextAuthor, type TextPlace, type TextService } from '@arklight/nimbi-kernel';
import { speakers, type Dialogue, type Proactive, type ReplyContext } from './dialogue/dialogue.ts';
import type { Header } from './dialogue/header.ts';
import { isFarewell, speakScore } from './initiative.ts';
import { sigmoid } from './liveliness.ts';
import type { Persona } from './persona.ts';
import { fill } from './text.ts';
import { modelFor } from './model.ts';

const perStage = z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]);

export const textTalkConfigSchema = z
  .object({
    /** After a mention in a channel, she answers the owner there without one for this long. */
    channelWindowMinutes: z.number().positive().default(5),
    /** One more message when the owner stops answering. */
    follow: z.boolean().default(true),
    /** Waits for the header's short, normal and long (seconds). */
    followSec: z.tuple([z.number().positive(), z.number().positive(), z.number().positive()]).default([10, 15, 30]),
    /** Up to this share more or less. */
    followJitter: z.number().min(0).max(0.9).default(0.4),
    /**
     * Per closeness stage (wary, acquainted, friends, family), the chance = the judge's score / 100 times
     * this (less familiar, fewer double messages), and the wait times this.
     */
    followChance: perStage.default([0.4, 0.7, 0.9, 1]),
    followWaitScale: perStage.default([1.5, 1.2, 1, 0.8]),
    /** Replies a day to each person other than the owner (the model costs); 0: none. */
    perDay: z.number().int().nonnegative().default(25),
    /** After a restart, how many of a conversation's last lines come back from the log (it was still going on). */
    recallLines: z.number().int().nonnegative().default(10),
    /**
     * After a restart, the main conversation's lines also come back when it already ended, if less than this many
     * hours ago (0: only one still going on). 2026-12-18 (the owner): after a restart she had lost what they had just
     * talked about, and "this" in the next call found an older memory instead.
     */
    recallEndedHours: z.number().nonnegative().default(6),
    /**
     * At most this many sentences in one reply of hers, or in one more message right after it (0: no limit)
     * (2026-11-27). 2026-11-28 (the owner): no limit. Leaving the rest unsent leaves what she meant unsaid; shortness
     * comes from oneNote and firstNote only.
     */
    maxSentences: z.number().int().nonnegative().default(0),
    /**
     * At most this many sentences in a message she starts herself (0: no limit): one more when they stop answering,
     * asking to join a call, and a plan reminder. No limit, as above.
     */
    firstSentences: z.number().int().nonnegative().default(0),
    /** From this many replies on she tends to wind the talk down (chance rising to 1 at perDay). */
    windDownFrom: z.number().int().nonnegative().default(20),
  })
  .strict();
export type TextTalkConfig = z.output<typeof textTalkConfigSchema>;

/** Before starting to type, the time to read (ms; 2026-11-20, the owner's idea: a person's pace). */
export const readMs = (rnd: () => number = Math.random) => Math.round(600 + rnd() * 1600);

/** The time to type a text: like a phone (4 to 7 characters a second) plus a moment to think; at most 15 s. */
export function typingMs(text: string, rnd: () => number = Math.random): number {
  const chars = [...text].length;
  const perSec = 4 + rnd() * 3;
  return Math.round(Math.min(15_000, 400 + rnd() * 800 + (chars / perSec) * 1000));
}

type MoreWeights = NonNullable<Persona['text']>['more'];

/** The chance to write one more message right after hers (sent: messages in a row so far, at least 1). */
export function moreChance(w: MoreWeights, o: { stage: number; mood: number; moodBase: number; sent: number; goodbye?: boolean; chars?: number }): number {
  if (o.sent >= w.max) return 0;
  // a long message of hers said much already: less likely to add more (e^(-(chars - shortChars) / longChars))
  const long = o.chars && o.chars > w.shortChars ? Math.exp(-(o.chars - w.shortChars) / w.longChars) : 1;
  return sigmoid(w.bias + w.closeness * o.stage + w.mood * (o.mood - o.moodBase)) * w.decay ** (o.sent - 1) * (o.goodbye ? w.goodbye : 1) * long;
}

/** The chance she winds the talk down at the n-th reply of the day (n from 1). */
export function windDownChance(n: number, from: number, perDay: number): number {
  if (n < from) return 0;
  return Math.min(1, (n - from + 1) / Math.max(1, perDay - from + 1));
}

/** Waits; false when the signal stopped it. */
export function pause(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve(true);
    }, ms);
    const stop = () => {
      clearTimeout(t);
      resolve(false);
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** A reply in text: all sentences joined. Empty when she chose to stay silent. */
export async function replyText(dialogue: Dialogue, user: string, o: { context?: ReplyContext; signal?: AbortSignal; proactive?: Proactive; maxSentences?: number; who?: string } = {}): Promise<{ header?: Header; text: string; raw: string }> {
  let header: Header | undefined;
  let raw = '';
  const parts: string[] = [];
  for await (const ev of dialogue.reply(user, { ...o, via: 'text' })) {
    if (ev.type === 'header') header = ev.header;
    // a cap, when set (none by default since 2026-11-28): the rest is not sent
    else if (ev.type === 'sentence' && (!o.maxSentences || parts.length < o.maxSentences)) parts.push(ev.text);
    else if (ev.type === 'done') raw = ev.raw;
  }
  return { header, text: header?.move === 'silent' ? '' : parts.join(''), raw };
}

/** The middle of the last five (ms), or null. */
export const typicalDelay = (delays: number[]) => (delays.length ? [...delays].sort((a, b) => a - b)[Math.floor(delays.length / 2)]! : null);

/** Whose model a reply to them uses ([llm] people). */
const idOf = (p: TextAuthor) => (p.owner ? 'owner' : p.id || 'others');

const withNote = (c: ReplyContext | undefined, note: string): ReplyContext | undefined => (note ? { ...c, note: `${c?.note ?? ''}${note}` } : c);

/**
 * Where the conversation is going on now (with the message to react to). local: the dm command; the owner's
 * message is made up, and what she writes is only logged (no reading time, typing, reactions or sending).
 */
type Place = { place: TextPlace; messageId: string; local?: boolean };

/** One conversation: its place in the log (absent: the main one) and its own record and reply state. */
type Conv = { key?: string; dialogue: Dialogue; state: { ac: AbortController | null; pending: string; who?: string } };

/** The owner, when the driver does not say who wrote (the dm command, older drivers). */
const OWNER: TextAuthor = { id: '', name: '', owner: true };

/** A call she would like to join: its id and name, and whether it is her usual place. */
export type CallToAsk = { channelId: string; name: string; usual: boolean };

export interface TextAskService {
  /**
   * Asks someone in text whether she may join their call (a message she writes herself): by DM, or with a mention
   * in a channel. again: asking once more after no answer. Resolves whether a message was sent.
   */
  askToJoin(person: TextAuthor, call: CallToAsk, via: TextPlace, o?: { again?: boolean }): Promise<boolean>;
  /** A message she writes herself to someone, with a note on why (a promise's time). Resolves whether one was sent. */
  write(person: TextAuthor, via: TextPlace, note: string): Promise<boolean>;
}

declare module '@arklight/nimbi-kernel' {
  interface NimbiEvents {
    /** Someone she asked answered: whether she joined (their yes) or not. */
    'brain.join-answer': { personId: string; joined: boolean };
  }
  interface NimbiServices {
    textAsk: TextAskService;
  }
}

/** A text service that sends nowhere (no text driver; the dm command still works, its answers are only logged). */
const nowhere: TextService = { maxLength: 1900, send: async () => {}, typing: async () => {}, react: async () => {} };

export class TextTalkModule implements NimbiModule {
  readonly id = 'brain.text';
  readonly configSection = 'text';
  readonly provides = ['textAsk'];
  // the text conversation goes with the conversation (talk, which has the language model): without it this
  // module does nothing
  readonly wants = ['persona', 'talk', 'llm', 'text', 'presence', 'voice', 'memory'];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly random: () => number;

  constructor(opts: { random?: () => number } = {}) {
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(textTalkConfigSchema, ctx.config, 'text');
    // judges whether one more message would be natural ([llm] jobs: judge)
    const llm = modelFor(ctx.services, 'judge');
    if (!ctx.services.has('talk') || !llm) {
      ctx.log.info('the text conversation is off: no conversation (talk) or language model');
      return;
    }
    const { persona, lang, settings } = ctx.services.get('persona');
    const t = persona.text;
    if (!t) throw new Error('the persona has no [text], which the text conversation needs');
    if (!persona.initiative) throw new Error('the persona has no [initiative] (the judge lines are shared)');
    const callRequest = lang.phrases?.callRequest ? new RegExp(lang.phrases.callRequest, 'iu') : null;
    const talk = ctx.services.get('talk');
    // without a text driver (no Discord): only the dm command, and what she writes is logged
    const text: TextService = ctx.services.has('text') ? ctx.services.get('text') : nowhere;
    if (!ctx.services.has('text')) ctx.log.info('text: no text driver, so only the dm command (her answers are logged)');
    const voice = () => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const presence = () => (ctx.services.has('presence') ? ctx.services.get('presence') : null);
    const memory = () => (ctx.services.has('memory') ? ctx.services.get('memory') : null);
    /** Keeps what she wrote in the log (in that conversation's place); its number goes with the conversation line. */
    const keep = (c: Conv, said: string, h: Header | undefined) => memory()?.said({ text: said, interrupted: false, place: c.key, header: h?.found ? { move: h.move, mood: h.mood } : undefined });
    const rnd = this.random;
    const log = (m: string) => ctx.log.info(m);
    /** How close she is to someone (default the owner; 0: the most distant). Without memory: friends for the owner, wary for others. */
    const stageIndex = (who?: TextAuthor) => memory()?.stageIndex(who && !who.owner ? who.id : undefined) ?? (who && !who.owner ? 0 : 2);
    const mark = speakers(lang).line;

    // ---- conversations: the owner's DMs share the call's; a DM with someone else, and a channel, are their own ----
    const main: Conv = { dialogue: talk.dialogue, state: { ac: null, pending: '' } };
    const convs = new Map<string, Conv>();
    /**
     * A conversation she has nothing of in mind (after a restart) that is still going on in the log: its last lines
     * go back into it, so a "yes" right after a restart is not taken as talk not meant for her (2026-11-27, the owner).
     */
    /**
     * What she has in mind lacks lines the log has for a conversation still going on (after a restart, or said where she
     * did not see it): the missing ones, after the newest line she has (by log number), go back in, at most recallLines;
     * with nothing in mind, the last recallLines. Not while a reply is being made there (2026-11-27, the owner).
     */
    const recallRecent = (c: Conv) => {
      const m = memory();
      const log2 = m?.log;
      if (!m || !log2 || c.state.ac || c.state.pending) return;
      const sid = c.key ? log2.sessionIn(c.key) : (log2.sessionId ?? (cfg.recallEndedHours > 0 ? log2.lastEndedMain(cfg.recallEndedHours * 3_600_000) : null));
      if (!sid) return;
      const lines = c.dialogue.lines;
      const ids = lines.map((l) => l.id).filter((n): n is number => typeof n === 'number');
      // lines without log numbers (made up, or kept from before) cannot be matched: leave it
      if (lines.length > 0 && ids.length === 0) return;
      const newest = ids.length ? Math.max(...ids) : -1;
      const names = m.names();
      const rows = log2
        .turns(sid)
        .filter((r) => r.role !== 'event' && r.text.trim() && r.id > newest)
        .slice(-cfg.recallLines);
      for (const r of rows) {
        if (r.role === 'assistant') c.dialogue.push({ role: 'assistant', text: r.text, cut: !!r.interrupted, id: r.id });
        else {
          const other = r.speaker_id && r.speaker_id !== m.settings.ownerId ? (names[r.speaker_id] ?? r.speaker_id) : null;
          c.dialogue.push({ role: 'user', text: other ? mark(other, r.text) : r.text, id: r.id });
        }
      }
      if (rows.length) log(`  brought back ${rows.length} line(s) of ${c.key ?? 'the main conversation'} from the log that she did not have in mind`);
    };
    // the main conversation (the owner's DMs and calls) at start, once every module runs
    ctx.bus.on('kernel.started', () => recallRecent(main));
    const convFor = (place: TextPlace, from: TextAuthor): Conv => {
      if (place.kind === 'dm' && from.owner) return main;
      const key = place.kind === 'dm' ? `dm:${from.id}` : `ch:${place.channelId}`;
      if (place.kind === 'channel') memory()?.namePlace(key, place.name);
      let c = convs.get(key);
      if (!c) convs.set(key, (c = { key, dialogue: talk.newDialogue(), state: { ac: null, pending: '' } }));
      return c;
    };

    // ---- replies a day to people other than the owner (kept in state.db, so a restart does not reset them) ----
    const today = () => {
      const d = new Date();
      return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    };
    type Counts = { day: string; n: Record<string, number> };
    const keptCounts = ctx.state.adopt<Counts>('repliesToday', join(ctx.dataDir, 'replies-today.json'));
    let counts: Counts = keptCounts && typeof keptCounts === 'object' && keptCounts.n ? keptCounts : { day: today(), n: {} };
    const repliesTo = (id: string) => (counts.day === today() ? (counts.n[id] ?? 0) : 0);
    const countReply = (who: TextAuthor) => {
      if (who.owner) return;
      if (counts.day !== today()) counts = { day: today(), n: {} };
      counts.n[who.id] = (counts.n[who.id] ?? 0) + 1;
      try {
        ctx.state.set('repliesToday', counts);
      } catch {
        // without it the count only lasts until a restart
      }
    };
    const overLimit = (who: TextAuthor) => !who.owner && repliesTo(who.id) >= cfg.perDay;

    const later = (f: () => void, ms: number) => {
      const h = setTimeout(() => {
        this.timers.delete(h);
        f();
      }, ms);
      h.unref?.();
      this.timers.add(h);
      return h;
    };
    const ownerInCall = () => {
      const v = voice();
      return !!v && v.channelId !== null && v.ownerChannel() === v.channelId;
    };
    const placeNote = (p: TextPlace) => (p.kind === 'channel' ? fill(t.channelNote, { where: p.name }) : t.dmNote);
    const label = (p: TextPlace) => (p.kind === 'channel' ? `#${p.name}` : 'DM');
    /** "typing..." while the text is typed (Discord shows it about 10 s, so again every 8 s). false: stopped. */
    const typeFor = async (p: TextPlace, s: string, signal: AbortSignal): Promise<boolean> => {
      void text.typing(p).catch(() => {});
      const iv = setInterval(() => void text.typing(p).catch(() => {}), 8000);
      iv.unref?.();
      try {
        return await pause(typingMs(s, rnd), signal);
      } finally {
        clearInterval(iv);
      }
    };
    const send = async (p: TextPlace, s: string) => text.send(p, s).catch((e: unknown) => log(`cannot send to ${label(p)}: ${e instanceof Error ? e.message : String(e)}`));
    // ---- one more message right after hers (a burst; 2026-11-25, the owner: not one big block) ----
    const moodNow = () => (ctx.services.has('mood') ? ctx.services.get('mood').value : persona.mood.base);
    /**
     * After a message of hers: dice decide whether she writes one more, made anew; again after that, less likely
     * each time. A message from the owner (it aborts ac) ends it. Gives the last header (for the wait).
     */
    const burst = async (c: Conv, who: TextAuthor, at: Place, ac: AbortController, last: Header | undefined, goodbye = false, lastText = ''): Promise<Header | undefined> => {
      for (let sent = 1; ; sent++) {
        if (overLimit(who)) return last;
        const p = moreChance(t.more, { stage: stageIndex(who), mood: moodNow(), moodBase: persona.mood.base, sent, goodbye, chars: [...lastText].length });
        const pct = `${Math.round(p * 100)}%`;
        if (rnd() >= p) {
          if (p > 0) log(`  not writing more (${pct})`);
          return last;
        }
        const r = await replyText(c.dialogue, '', { who: idOf(who), proactive: 'more', context: { note: `${placeNote(at.place)}${t.oneNote}` }, signal: ac.signal, maxSentences: cfg.maxSentences });
        if (ac.signal.aborted) return last;
        if (!r.text.trim()) {
          log(`  was going to write more (${pct}), but had nothing to add`);
          return last;
        }
        if (!(at.local ? !ac.signal.aborted : await typeFor(at.place, r.text, ac.signal))) return last;
        c.dialogue.record({ user: '', assistant: r.text, cut: false, header: r.header }, { assistant: keep(c, r.text, r.header) });
        countReply(who);
        ctx.bus.emit('brain.said', { said: r.text, proactive: true, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(`her (${label(at.place)}, one more right after, ${pct}${r.header?.found ? `, ${r.header.move}, ${r.header.mood}` : ''}) "${r.text}"`);
        if (!at.local) await send(at.place, r.text);
        pace.lastSentAt = Date.now();
        last = r.header;
        lastText = r.text;
      }
    };

    // ---- one more message when the owner stops answering ----
    /** The owner's last five answer times (ms), and when she last sent. */
    const pace = { delays: [] as number[], lastSentAt: 0 };
    const usualSec = () => {
      const d = typicalDelay(pace.delays);
      return d === null ? null : d / 1000;
    };
    const follow = { timer: null as ReturnType<typeof setTimeout> | null, ac: null as AbortController | null, spokeUp: false, sec: 0, at: null as Place | null, conv: main };
    const cancelFollow = () => {
      if (follow.timer) {
        clearTimeout(follow.timer);
        this.timers.delete(follow.timer);
      }
      follow.timer = null;
      follow.ac?.abort();
      follow.ac = null;
    };
    const startFollowTimer = () => {
      if (follow.timer) {
        clearTimeout(follow.timer);
        this.timers.delete(follow.timer);
      }
      follow.timer = later(() => void fireFollow(), follow.sec * 1000);
    };
    const scheduleFollow = (wait: string | undefined) => {
      cancelFollow();
      if (!cfg.follow || wait === 'none' || follow.spokeUp) return;
      // less familiar, longer waits; whether to send is decided after the wait, from the conversation
      const i = stageIndex();
      const [s, n, l] = cfg.followSec;
      const base = ({ short: s, normal: n, long: l } as Record<string, number>)[wait ?? 'normal'] ?? n;
      const usual = usualSec();
      // never sooner than 1.5 times their usual answer time
      follow.sec = Math.max(base * (cfg.followWaitScale[i] ?? 1), usual ? usual * 1.5 : 0) * (1 + (rnd() * 2 - 1) * cfg.followJitter);
      startFollowTimer();
    };
    // the owner is typing: the wait starts over
    ctx.bus.on('text.typing', ({ from }) => {
      if (from && !from.owner) return;
      if (follow.timer) startFollowTimer();
    });
    const fireFollow = async () => {
      follow.timer = null;
      const c = follow.conv;
      // quiet hours do not apply here: they are in the middle of talking (2026-11-20)
      const skip = follow.spokeUp ? 'already sent one more' : c.state.ac ? 'making a reply' : ownerInCall() ? 'the owner is in the call' : '';
      if (skip) return void log(`  not sending one more (${skip})`);
      const at = follow.at;
      if (!at) return;
      const ac = new AbortController();
      follow.ac = ac;
      try {
        const scale = cfg.followChance[stageIndex()] ?? 0.9;
        const usual = usualSec();
        const hint = fill(t.followHint, { sec: Math.round(follow.sec), usual: usual ? fill(t.followUsual, { sec: Math.round(usual) }) : '' });
        const score = await speakScore(llm, persona, talk.lines, hint, ac.signal, 'follow-judge').catch(() => null);
        if (ac.signal.aborted) return;
        const chance = ((score ?? 50) / 100) * scale;
        const why = `the moment ${score ?? 'unknown'}/100 x stage ${scale} -> ${Math.round(chance * 100)}%`;
        if (rnd() >= chance) {
          follow.spokeUp = true;
          return void log(`  not sending one more (${why})`);
        }
        log(`  sending one more (${why})`);
        const note = `${placeNote(at.place)}${t.firstNote}${fill(t.followNote, { sec: Math.round(follow.sec) })}`;
        const context = withNote(await talk.proactiveContext('silence'), note);
        if (ac.signal.aborted) return;
        const r = await replyText(c.dialogue, '', { who: 'owner', proactive: 'silence', context, signal: ac.signal, maxSentences: cfg.firstSentences });
        if (ac.signal.aborted) return;
        // even when she decides not to, nothing more until they write (at most two in a row)
        follow.spokeUp = true;
        if (!r.text.trim()) return void log(`  was going to send one more in ${label(at.place)}, but did not`);
        if (!(at.local ? !ac.signal.aborted : await typeFor(at.place, r.text, ac.signal))) return;
        follow.ac = null;
        c.dialogue.record({ user: '', assistant: r.text, cut: false, header: r.header }, { assistant: keep(c, r.text, r.header) });
        ctx.bus.emit('brain.said', { said: r.text, proactive: true, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(`her (${label(at.place)}, one more after ${Math.round(follow.sec)} s without an answer${r.header?.found ? `, ${r.header.move}, ${r.header.mood}` : ''}) "${r.text}"`);
        if (!at.local) await send(at.place, r.text);
        pace.lastSentAt = Date.now();
      } catch (e) {
        if (!ac.signal.aborted) log(`could not make one more message in ${label(at.place)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    // ---- messages that came while she slept: read when she wakes, a conversation at a time ----
    const slept: { said: string; at: Place; from: TextAuthor }[] = [];
    ctx.bus.on('brain.sleep', ({ state }) => {
      if (state !== 'awake' && state !== 'groggy') return;
      const waiting = slept.splice(0);
      const by = new Map<string, typeof waiting>();
      for (const m of waiting) {
        const k = m.at.place.kind === 'dm' ? `dm:${m.from.owner ? '' : m.from.id}` : `ch:${m.at.place.channelId}:${m.from.id}`;
        by.set(k, [...(by.get(k) ?? []), m]);
      }
      const missed = persona.sleep?.missedNote ?? '';
      for (const ms of by.values()) {
        const last = ms.at(-1)!;
        log(`  reading ${ms.length} message(s) from ${last.from.owner ? 'the owner' : last.from.name} that came while she slept`);
        void answer(ms.map((m) => m.said).join('\n'), last.at, last.from, missed);
      }
    });

    // ---- invitations and asking to join ----
    const inviteUntil = new Map<string, number>();
    const pr = persona.presence;
    const OWNER_KEY = '';
    const asked = new Map<string, { call: CallToAsk; at: number }>();

    // ---- answering ----
    const answer = async (said: string, at: Place, from: TextAuthor, extra = '') => {
      // asleep (2026-11-26): each message is a call that may wake her; else it waits until she wakes
      const sl = ctx.services.has('sleep') ? ctx.services.get('sleep') : null;
      // in bed: she may answer, sleepily (the note comes from sleep); else it waits too
      const waits = sl?.state === 'bed' ? !sl.bedReply() : !!sl?.asleep && !sl.called(from.owner ? undefined : from.id, `a message from ${from.owner ? 'the owner' : from.name}`);
      if (waits) {
        slept.push({ said, at, from });
        return void log(`${from.owner ? 'owner' : from.name} (${label(at.place)}) "${said}" (she is ${sl?.state === 'bed' ? 'in bed' : 'asleep'}; read when she wakes)`);
      }
      if (from.owner && ownerInCall()) return talk.chat(said);
      const c = convFor(at.place, from);
      recallRecent(c);
      const where = label(at.place);
      const who = from.owner ? 'owner' : from.name;
      memory()?.heard({ text: said, kind: 'turn', source: 'text', durationMs: 0, speakerId: from.owner ? undefined : from.id, name: from.name, place: c.key });
      if (overLimit(from)) return void log(`${who} (${where}) "${said}" (not answered: ${cfg.perDay} replies today)`);
      if (from.owner) {
        // their usual answer time (from her last message to theirs; 2026-11-20: she chased someone in class answering every minute)
        if (pace.lastSentAt) pace.delays = [...pace.delays, Math.min(600_000, Date.now() - pace.lastSentAt)].slice(-5);
        pace.lastSentAt = 0;
        cancelFollow();
        follow.spokeUp = false;
        follow.at = at;
        follow.conv = c;
      }
      log(`${who} (${where}) "${said}"`);
      const state = c.state;
      // a new message while she is still typing: both are answered as one
      state.ac?.abort();
      const ac = new AbortController();
      state.ac = ac;
      const line = from.owner ? said : mark(from.name, said);
      const user = state.pending ? `${state.pending}\n${line}` : line;
      // lines of several people answered as one count as others'
      state.who = state.pending && state.who !== idOf(from) ? 'others' : idOf(from);
      state.pending = user;
      // maybe an invitation: if she joins, she writes join (the owner in no call: her usual place, "the usual place?", or
      // she tells them to join one first). It lasts a few minutes, for "yes" after her question. Someone else's too
      // (2026-11-26, the owner; within their replies a day), to their call, while she is in none.
      const inviter = from.owner ? OWNER_KEY : from.id;
      const theirCall = from.owner ? null : (voice()?.calls?.().find((c) => c.people.some((p) => p.id === from.id)) ?? null);
      const free = (voice()?.channelId ?? null) === null;
      if ((from.owner || free) && (callRequest?.test(user) ?? false)) inviteUntil.set(inviter, Date.now() + 5 * 60_000);
      const invited = (inviteUntil.get(inviter) ?? 0) > Date.now() && (from.owner || free);
      const usual = presence()?.usualPlace?.() ?? null;
      const callNote = from.owner
        ? voice()?.ownerChannel()
          ? t.callIn
          : usual && t.callUsual
            ? fill(t.callUsual, { place: usual.name })
            : t.callOut
        : theirCall
          ? t.callIn
          : t.callOut;
      // someone she asked whether she may join their call
      const ask = asked.get(from.owner ? OWNER_KEY : from.id);
      const askNote = ask && Date.now() - ask.at < 30 * 60_000 && pr?.askedNote ? fill(pr.askedNote, { place: ask.call.name }) : '';
      // near the day's limit with someone: she tends to wind the talk down
      const n = repliesTo(from.id) + 1;
      const windDown = !from.owner && rnd() < windDownChance(n, cfg.windDownFrom, cfg.perDay);
      if (windDown) log(`  winding the talk down (reply ${n} of ${cfg.perDay} today)`);
      const note = `${extra}${placeNote(at.place)}${t.oneNote}${at.local ? '' : t.reactionNote}${invited ? callNote : ''}${askNote}${windDown ? t.windDownNote : ''}`;
      try {
        // the time to read (the reply is made meanwhile)
        const read = at.local ? Promise.resolve(true) : pause(readMs(rnd), ac.signal);
        const context = withNote(await talk.textContext(user), note);
        if (ac.signal.aborted) return;
        const [readDone, r] = await Promise.all([read, replyText(c.dialogue, user, { who: state.who, context, signal: ac.signal, maxSentences: cfg.maxSentences })]);
        if (!readDone || ac.signal.aborted) return;
        if (r.header?.emoji) {
          log(`  reacting in ${where}: ${r.header.emoji}`);
          if (!at.local) await text.react(at.messageId, at.place, r.header.emoji).catch((e: unknown) => log(`  cannot react: ${e instanceof Error ? e.message : String(e)}`));
        }
        // "typing..." while typing (a new message meanwhile makes it again, together)
        if (r.text && !(at.local ? !ac.signal.aborted : await typeFor(at.place, r.text, ac.signal))) return;
        state.pending = '';
        state.ac = null;
        const userId = memory()?.takeUserId(c.key);
        c.dialogue.record({ user, assistant: r.text, cut: false, header: r.header }, { user: userId, assistant: r.text ? keep(c, r.text, r.header) : undefined });
        if (r.text) countReply(from);
        ctx.bus.emit('brain.said', { said: r.text, proactive: false, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(r.text ? `her (${where}${r.header?.found ? `, ${r.header.move}, ${r.header.mood}` : ''}) "${r.text}"` : `her (${where}) (wrote no reply: ${r.header?.found ? `${r.header.move} ${r.header.mood}` : 'no header'}; the model wrote ${JSON.stringify(r.raw.slice(0, 160))})`);
        if (r.text) {
          if (!at.local) await send(at.place, r.text);
          if (from.owner) pace.lastSentAt = Date.now();
        }
        if (askNote) {
          // the answer of someone she asked: join (she came on her own, so she listens first) or not
          asked.delete(from.owner ? OWNER_KEY : from.id);
          const yes = r.header?.act === 'join';
          ctx.bus.emit('brain.join-answer', { personId: from.owner ? memory()?.settings.ownerId ?? 'owner' : from.id, joined: yes });
          if (yes) {
            if (!(await presence()?.joinCall(ask!.call.channelId, `${who} said yes in ${where}`, { dropIn: true }))) log('  could not join their call');
            return;
          }
          log(`  ${who} did not say yes to her joining`);
        }
        if (r.header?.act === 'join' && from.owner) {
          // invited: no follow-up, she joins (the owner's call, or her usual place to wait)
          inviteUntil.delete(inviter);
          if (!(await presence()?.joinOwner(`called in ${where}`, { arrive: true }))) log('  said she would join, but the owner is in no call and she has no usual place');
          return;
        }
        // she went to bed: no more messages after her good night
        if (r.header?.act === 'sleep') return;
        if (r.header?.act === 'join' && invited && theirCall) {
          // someone else's invitation: their call, a word once in
          inviteUntil.delete(inviter);
          if (!(await presence()?.joinCall(theirCall.channelId, `${who} called her in ${where}`, { arrive: true }))) log(`  said she would join, but could not join ${theirCall.name}`);
          return;
        }
        // maybe one more, and another (a new message ends it); not while winding down; after a goodbye less often
        let last = r.header;
        const goodbye = (!!lang.phrases && isFarewell(said, lang.phrases)) || r.header?.wait === 'none';
        if (r.text && !windDown) {
          const more = new AbortController();
          state.ac = more;
          last = await burst(c, from, at, more, r.header, goodbye, r.text).catch((e: unknown) => {
            if (!more.signal.aborted) log(`could not make one more message in ${where}: ${e instanceof Error ? e.message : String(e)}`);
            return r.header;
          });
          if (state.ac === more) state.ac = null;
          if (more.signal.aborted) return;
        }
        if (from.owner) scheduleFollow(last?.wait);
      } catch (e) {
        if (ac.signal.aborted) return;
        state.pending = '';
        state.ac = null;
        log(`could not make a reply in ${where}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    ctx.commands.register({
      name: 'dm',
      usage: 'dm <text>',
      summary: 'make up a DM from the owner (her answer is only logged, not sent)',
      permission: 'talk',
      run: ({ args }) => {
        const said = args.join(' ').trim();
        if (!said) throw new Error('wants something to say');
        void answer(said, { place: { kind: 'dm' }, messageId: '', local: true }, OWNER);
      },
    });

    // a channel: after a mention, everything that person says there for a while
    const channelUntil = new Map<string, number>();
    ctx.bus.on('text.message', ({ id, place, text: said, mentioned, from: by }) => {
      const from = by ?? OWNER;
      if (place.kind === 'dm') {
        if (said.trim()) void answer(said.trim(), { place, messageId: id }, from);
        return;
      }
      const k = `${place.channelId}:${from.id}`;
      if (!mentioned && (channelUntil.get(k) ?? 0) <= Date.now()) return;
      const s = said.trim() || (mentioned ? t.called : '');
      if (!s) return;
      channelUntil.set(k, Date.now() + cfg.channelWindowMinutes * 60_000);
      void answer(s, { place, messageId: id }, from);
    });

    // ---- asking whether she may join someone's call (2026-11-26, the owner) ----
    /** A message she writes herself, to someone, with a note on why. Resolves whether it was sent. */
    const writeTo = async (person: TextAuthor, via: TextPlace, why: string, proactive: Proactive, what: string): Promise<boolean> => {
      if (ctx.services.has('sleep') && ctx.services.get('sleep').away) return false;
      const c = person.owner ? main : convFor(via.kind === 'dm' ? { kind: 'dm', userId: person.id } : via, person);
      if (c.state.ac) return false; // a reply is being made there
      const ac = new AbortController();
      c.state.ac = ac;
      try {
        const note = `${placeNote(via)}${t.firstNote || t.oneNote}${why}`;
        const context = withNote(await talk.textContext(person.owner ? '' : mark(person.name, '')), note);
        const r = await replyText(c.dialogue, '', { who: idOf(person), proactive, context, signal: ac.signal, maxSentences: cfg.firstSentences });
        if (ac.signal.aborted || !r.text) return false;
        c.dialogue.record({ user: '', assistant: r.text, cut: false, header: r.header }, { assistant: keep(c, r.text, r.header) });
        ctx.bus.emit('brain.said', { said: r.text, proactive: true, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(`her (${label(via)}, ${what}) "${r.text}"`);
        await text.send(via, r.text, via.kind === 'channel' ? { mention: person.id } : undefined).catch((e: unknown) => log(`cannot send to ${label(via)}: ${e instanceof Error ? e.message : String(e)}`));
        // in a channel, what they say there next is for her (no mention needed)
        if (via.kind === 'channel') channelUntil.set(`${via.channelId}:${person.id}`, Date.now() + cfg.channelWindowMinutes * 60_000);
        return true;
      } catch (e) {
        if (!ac.signal.aborted) log(`could not write in ${label(via)}: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      } finally {
        if (c.state.ac === ac) c.state.ac = null;
      }
    };
    const askToJoin: TextAskService['askToJoin'] = async (person, call, via, o = {}) => {
      if (!pr?.askNote) return false;
      const vars = { name: person.owner ? settings.userName || '' : person.name, place: call.name, usual: call.usual ? pr.usualMark : '' };
      const sent = await writeTo(person, via, fill(o.again ? pr.askAgainNote : pr.askNote, vars), 'ask', `asking ${person.owner ? 'the owner' : person.name} whether she may join ${call.name}${o.again ? ', again' : ''}`);
      if (sent) asked.set(person.owner ? OWNER_KEY : person.id, { call, at: Date.now() });
      return sent;
    };
    const write: TextAskService['write'] = (person, via, note) => writeTo(person, via, note, 'silence', `to ${person.owner ? 'the owner' : person.name}, on her own`);
    ctx.services.provide('textAsk', { askToJoin, write });
  }

  async stop(): Promise<void> {
    for (const h of this.timers) clearTimeout(h);
    this.timers.clear();
  }
}
