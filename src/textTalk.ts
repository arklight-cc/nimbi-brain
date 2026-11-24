/**
 * Talking in text (DMs and server channels, 2026-11-20). If the owner is in her call, she answers aloud;
 * otherwise in text, at a person's pace: a moment to read (the reply is made meanwhile), "typing..." for as
 * long as the text takes to type, then send. She may react with an emoji.
 * - A channel: she answers when mentioned, then for channelWindowMinutes to everything the owner says there.
 * - A new message while she is still typing: both are answered as one.
 * - An invitation to a call: the reply decides (join in the header), she joins the owner's call.
 * - The owner stops answering: after the header's wait, a judge (follow-judge.md) scores whether one more
 *   message is natural; at most one, then she waits for them. Not sooner than 1.5 times their usual pace.
 */
import { parseSection, z, type ModuleContext, type NimbiModule, type TextPlace, type TextService } from '@arklight/nimbi-kernel';
import type { Dialogue, Proactive, ReplyContext } from './dialogue/dialogue.ts';
import type { Header } from './dialogue/header.ts';
import { speakScore } from './initiative.ts';
import { fill } from './text.ts';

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

/**
 * A text reply cut into messages, as people send them: after each sentence a new message with the given
 * chance (stops: the language's full stops; line breaks always cut).
 */
export function splitPieces(text: string, stops: string, chance: number, rnd: () => number = Math.random): string[] {
  const esc = stops.replace(/[\]\\^-]/g, '\\$&');
  const after = new RegExp(`(?<=[${esc}])(?![${esc}])`, 'u');
  const out: string[] = [];
  for (const line of text.split(/\n+/)) {
    let fresh = true;
    for (const s of line.split(after).map((x) => x.trim()).filter(Boolean)) {
      if (!fresh && rnd() >= chance) out[out.length - 1] += s;
      else out.push(s);
      fresh = false;
    }
  }
  return out;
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
export async function replyText(dialogue: Dialogue, user: string, o: { context?: ReplyContext; signal?: AbortSignal; proactive?: Proactive } = {}): Promise<{ header?: Header; text: string }> {
  let header: Header | undefined;
  const parts: string[] = [];
  for await (const ev of dialogue.reply(user, o)) {
    if (ev.type === 'header') header = ev.header;
    else if (ev.type === 'sentence') parts.push(ev.text);
  }
  return { header, text: header?.move === 'silent' ? '' : parts.join('') };
}

/** The middle of the last five (ms), or null. */
export const typicalDelay = (delays: number[]) => (delays.length ? [...delays].sort((a, b) => a - b)[Math.floor(delays.length / 2)]! : null);

const withNote = (c: ReplyContext | undefined, note: string): ReplyContext | undefined => (note ? { ...c, note: `${c?.note ?? ''}${note}` } : c);

/**
 * Where the conversation is going on now (with the message to react to). local: the dm command; the owner's
 * message is made up, and what she writes is only logged (no reading time, typing, reactions or sending).
 */
type Place = { place: TextPlace; messageId: string; local?: boolean };

/** A text service that sends nowhere (no text driver; the dm command still works, its answers are only logged). */
const nowhere: TextService = { maxLength: 1900, send: async () => {}, typing: async () => {}, react: async () => {} };

export class TextTalkModule implements NimbiModule {
  readonly id = 'brain.text';
  readonly configSection = 'text';
  readonly provides = [];
  readonly needs = ['persona', 'talk', 'llm'];
  readonly wants = ['text', 'presence', 'voice', 'memory'];
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly random: () => number;

  constructor(opts: { random?: () => number } = {}) {
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(textTalkConfigSchema, ctx.config, 'text');
    const { persona, lang } = ctx.services.get('persona');
    const t = persona.text;
    if (!t) throw new Error('the persona has no [text], which the text conversation needs');
    if (!persona.initiative) throw new Error('the persona has no [initiative] (the judge lines are shared)');
    const callRequest = lang.phrases?.callRequest ? new RegExp(lang.phrases.callRequest, 'iu') : null;
    const talk = ctx.services.get('talk');
    // without a text driver (no Discord): only the dm command, and what she writes is logged
    const text: TextService = ctx.services.has('text') ? ctx.services.get('text') : nowhere;
    if (!ctx.services.has('text')) ctx.log.info('text: no text driver, so only the dm command (her answers are logged)');
    const llm = ctx.services.get('llm').forRole('dialogue');
    const voice = () => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const presence = () => (ctx.services.has('presence') ? ctx.services.get('presence') : null);
    const memory = () => (ctx.services.has('memory') ? ctx.services.get('memory') : null);
    /** Keeps what she wrote in the log; its number goes with the conversation line. */
    const keep = (said: string, h: Header | undefined) => memory()?.said({ text: said, interrupted: false, header: h?.found ? { move: h.move, mood: h.mood } : undefined });
    const dialogue = talk.dialogue;
    const rnd = this.random;
    const log = (m: string) => ctx.log.info(m);
    /** Closeness stage (0 wary .. 3 family). Friends until closeness (memory) is ported. */
    /** How close she is to the owner (0: the most distant). Without memory: the third stage (friends). */
    const stageIndex = () => memory()?.stageIndex() ?? 2;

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
    /** A reply cut into messages (2026-11-25, the owner: not one big block). */
    const piecesOf = (s: string) => (s ? splitPieces(s, lang.sentences.stops, t.pieceChance, rnd) : []);
    /**
     * Sends the first piece, then types and sends the rest. Once the first is out she finishes, as people do
     * (a new message from the owner meanwhile is answered on its own).
     */
    const sendPieces = async (at: Place, pieces: string[]) => {
      if (at.local) return;
      const keepOn = new AbortController().signal;
      for (const [i, p] of pieces.entries()) {
        if (i > 0) await typeFor(at.place, p, keepOn);
        await send(at.place, p);
      }
    };
    const shown = (pieces: string[]) => (pieces.length > 1 ? ` (in ${pieces.length} messages)` : '');

    // ---- one more message when the owner stops answering ----
    /** The owner's last five answer times (ms), and when she last sent. */
    const pace = { delays: [] as number[], lastSentAt: 0 };
    const usualSec = () => {
      const d = typicalDelay(pace.delays);
      return d === null ? null : d / 1000;
    };
    const follow = { timer: null as ReturnType<typeof setTimeout> | null, ac: null as AbortController | null, spokeUp: false, sec: 0, at: null as Place | null };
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
    ctx.bus.on('text.typing', () => {
      if (follow.timer) startFollowTimer();
    });
    const state = { ac: null as AbortController | null, pending: '' };
    const fireFollow = async () => {
      follow.timer = null;
      // quiet hours do not apply here: they are in the middle of talking (2026-11-20)
      const skip = follow.spokeUp ? 'already sent one more' : state.ac ? 'making a reply' : ownerInCall() ? 'the owner is in the call' : '';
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
        const note = `${placeNote(at.place)}${fill(t.followNote, { sec: Math.round(follow.sec) })}`;
        const context = withNote(await talk.proactiveContext('silence'), note);
        if (ac.signal.aborted) return;
        const r = await replyText(dialogue, '', { proactive: 'silence', context, signal: ac.signal });
        if (ac.signal.aborted) return;
        // even when she decides not to, nothing more until they write (at most two in a row)
        follow.spokeUp = true;
        if (!r.text.trim()) return void log(`  was going to send one more in ${label(at.place)}, but did not`);
        const pieces = piecesOf(r.text);
        if (!(at.local ? !ac.signal.aborted : await typeFor(at.place, pieces[0]!, ac.signal))) return;
        follow.ac = null;
        dialogue.record({ user: '', assistant: r.text, cut: false, header: r.header }, { assistant: keep(r.text, r.header) });
        ctx.bus.emit('brain.said', { said: r.text, proactive: true, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(`her (${label(at.place)}, one more after ${Math.round(follow.sec)} s without an answer${r.header?.found ? `, ${r.header.move}, ${r.header.mood}` : ''}) "${pieces.join(' / ')}"${shown(pieces)}`);
        await sendPieces(at, pieces);
        pace.lastSentAt = Date.now();
      } catch (e) {
        if (!ac.signal.aborted) log(`could not make one more message in ${label(at.place)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    // ---- answering ----
    const answer = async (said: string, at: Place) => {
      if (ownerInCall()) return talk.chat(said);
      // their usual answer time (from her last message to theirs; 2026-11-20: she chased someone in class answering every minute)
      if (pace.lastSentAt) pace.delays = [...pace.delays, Math.min(600_000, Date.now() - pace.lastSentAt)].slice(-5);
      pace.lastSentAt = 0;
      const where = label(at.place);
      cancelFollow();
      follow.spokeUp = false;
      follow.at = at;
      log(`owner (${where}) "${said}"`);
      memory()?.heard({ text: said, kind: 'turn', source: 'text', durationMs: 0 });
      // a new message while she is still typing: both are answered as one
      state.ac?.abort();
      const ac = new AbortController();
      state.ac = ac;
      const user = state.pending ? `${state.pending}\n${said}` : said;
      state.pending = user;
      // maybe an invitation: if she joins, she writes join (if the owner is in no call, she tells them to join one first)
      const invited = callRequest?.test(user) ?? false;
      const note = `${placeNote(at.place)}${at.local ? '' : t.reactionNote}${invited ? (voice()?.ownerChannel() ? t.callIn : t.callOut) : ''}`;
      try {
        // the time to read (the reply is made meanwhile)
        const read = at.local ? Promise.resolve(true) : pause(readMs(rnd), ac.signal);
        const context = withNote(await talk.textContext(user), note);
        if (ac.signal.aborted) return;
        const [readDone, r] = await Promise.all([read, replyText(dialogue, user, { context, signal: ac.signal })]);
        if (!readDone || ac.signal.aborted) return;
        if (r.header?.emoji) {
          log(`  reacting in ${where}: ${r.header.emoji}`);
          if (!at.local) await text.react(at.messageId, at.place, r.header.emoji).catch((e: unknown) => log(`  cannot react: ${e instanceof Error ? e.message : String(e)}`));
        }
        // "typing..." while typing the first message (a new message meanwhile makes it again, together)
        const pieces = piecesOf(r.text);
        if (pieces.length && !(at.local ? !ac.signal.aborted : await typeFor(at.place, pieces[0]!, ac.signal))) return;
        state.pending = '';
        state.ac = null;
        const userId = memory()?.takeUserId();
        dialogue.record({ user, assistant: r.text, cut: false, header: r.header }, { user: userId, assistant: r.text ? keep(r.text, r.header) : undefined });
        ctx.bus.emit('brain.said', { said: r.text, proactive: false, move: r.header?.move, mood: r.header?.mood, wait: r.header?.wait, act: r.header?.act, via: 'text' });
        log(r.text ? `her (${where}${r.header?.found ? `, ${r.header.move}, ${r.header.mood}` : ''}) "${pieces.join(' / ')}"${shown(pieces)}` : `her (${where}) (wrote no reply)`);
        if (pieces.length) {
          await sendPieces(at, pieces);
          pace.lastSentAt = Date.now();
        }
        if (r.header?.act === 'join') {
          // invited: no follow-up, she joins
          if (!(await presence()?.joinOwner(`called in ${where}`, { arrive: true }))) log('  said she would join, but the owner is in no call');
        } else scheduleFollow(r.header?.wait);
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
        void answer(said, { place: { kind: 'dm' }, messageId: '', local: true });
      },
    });

    // a channel: after a mention, everything the owner says there for a while
    const channelUntil = new Map<string, number>();
    ctx.bus.on('text.message', ({ id, place, text: said, mentioned }) => {
      if (place.kind === 'dm') {
        if (said.trim()) void answer(said.trim(), { place, messageId: id });
        return;
      }
      if (!mentioned && (channelUntil.get(place.channelId) ?? 0) <= Date.now()) return;
      const s = said.trim() || (mentioned ? t.called : '');
      if (!s) return;
      channelUntil.set(place.channelId, Date.now() + cfg.channelWindowMinutes * 60_000);
      void answer(s, { place, messageId: id });
    });
  }

  async stop(): Promise<void> {
    for (const h of this.timers) clearTimeout(h);
    this.timers.clear();
  }
}
