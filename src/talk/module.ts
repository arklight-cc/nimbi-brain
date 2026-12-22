import { parseSection, z, type HearingService, type ModuleContext, type NimbiModule, type SpeechService } from '@arklight/nimbi-kernel';
import { modelFor, personModel } from '../model.ts';
import { Dialogue, speakers, type ReplyContext } from '../dialogue/dialogue.ts';
import { sigmoid } from '../liveliness.ts';
import { bargeInSchema, BargeInJudge, type Action, type UtteranceKind } from './judge.ts';
import { pauseAfter, Talker, type HeardTiming, type ProactiveKind } from './talker.ts';
import { Words } from './words.ts';

const range = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);

/** [talk]: the voice conversation. */
export const talkConfigSchema = z
  .object({
    /** She may answer with only a backchannel or stay quiet (aizuchi, silent). */
    through: z.boolean().default(true),
    /**
     * At start, one token from the language model (with the real persona) and one sentence of synthesis (the
     * language pack's warmupText), both thrown away, so the first reply is not slow.
     */
    warmup: z.boolean().default(true),
    /** Longest reply (tokens). Spoken, so short. */
    maxOutputTokens: z.number().int().positive().default(200),
    /** A sentence shorter than this is read together with the next (not the first). */
    minSentenceChars: z.number().int().nonnegative().default(15),
    /** Read the first clause of the first sentence early (she starts sooner)... */
    splitFirstClause: z.boolean().default(true),
    /** ...when the clause is at least this long. */
    minClauseChars: z.number().int().nonnegative().default(3),
    /** At most this many sentences per reply (0: no limit). 2026-11-20: told "three at most", she wrote 4 to 6 in 11 of 15.
     * 2026-11-28 (the owner): no limit. Stopping her after some sentences leaves what she meant unsaid; shortness
     * comes from the prompt only. */
    maxSentences: z.number().int().nonnegative().default(0),
    /** How much conversation goes to the model as is (characters), and how much is dropped at once when it overflows. */
    historyChars: z.number().int().positive().default(1300),
    historyDropChars: z.number().int().nonnegative().default(300),
    /** She may speak first (the reply header says how long to wait). */
    proactive: z.boolean().default(true),
    /** Sentences synthesized at a time. */
    lookahead: z.number().int().positive().default(2),
    /**
     * Silence between sentences (ms, varied within the range every time; 2026-11-19, the owner's idea): read
     * back to back, sentences are only about 0.1 s apart and sound rushed. sentence: after a full stop.
     * clause: after a clause cut early (none: it is mid-sentence). ellipsis: after trailing off.
     * None before the first sentence (the reply would sound late).
     */
    pauseMs: z
      .object({ sentence: range.default([250, 550]), clause: range.default([0, 0]), ellipsis: range.default([450, 800]) })
      .strict()
      .default({}),
    bargein: bargeInSchema.default({}),
  })
  .strict();
export type TalkConfig = z.output<typeof talkConfigSchema>;

/** What the owner said, once judged. dropped: too short or not recognized (no reply). */
export type HeardKind = UtteranceKind | 'dropped';

/** A source of what goes with a reply (memory, notes). Notes of all sources are joined in order. */
export type ContextSource = (said: string) => Promise<ReplyContext | undefined> | ReplyContext | undefined;
/** The same for speaking first. */
export type ProactiveSource = (kind: ProactiveKind) => Promise<ReplyContext | undefined> | ReplyContext | undefined;

export interface TalkService {
  /** Making or saying a reply. */
  readonly busy: boolean;
  /** Answer this as if the owner said it. */
  hear(text: string): void;
  /** Speak first; false while busy. */
  speakUp(kind?: ProactiveKind): boolean;
  /** Stop talking now (the stop command, barge-in). */
  interrupt(): void;
  /** Forget the conversation. */
  forget(): void;
  addContext(source: ContextSource): void;
  addProactiveContext(source: ProactiveSource): void;
  /** What goes with a reply in text (the voice's laughter note is dropped). */
  textContext(said: string): Promise<ReplyContext | undefined>;
  proactiveContext(kind: ProactiveKind): Promise<ReplyContext | undefined>;
  /**
   * Text said in a call: answered aloud (the chat command, a DM while in the call). from: someone other than the
   * owner ([persona] speakerNames; the claude command): kept under their id, and marked with their name for the reply.
   */
  chat(text: string, from?: string): void;
  /** The main conversation: the call and the owner's DMs. */
  readonly dialogue: Dialogue;
  /** Another conversation with the same model and persona (a DM with someone else, a channel). */
  newDialogue(): Dialogue;
  /** The conversation the model sees now (oldest first). */
  readonly lines: readonly { role: 'user' | 'assistant'; text: string }[];
  /** How long she must be talked over before she stops, in the current mood (ms). */
  yieldMs(): { general: number; stopWord: number };
}

declare module '@arklight/nimbi-kernel' {
  interface NimbiEvents {
    /** The owner finished an utterance and it was judged. duringSpeech: said while she talked. */
    'brain.heard': { kind: HeardKind; text: string; durationMs: number; duringSpeech: boolean; laughed: boolean; via: 'voice' | 'text' };
    /** A reply (or speaking first) was said and recorded. via: aloud, or in text (DMs, channels). */
    'brain.said': { said: string; proactive: boolean; move?: string; mood?: string; wait?: string; act?: string; via: 'voice' | 'text' };
  }
  interface NimbiServices {
    talk: TalkService;
  }
}

const EMOTION: Record<string, string> = { HAPPY: 'happy', SAD: 'sad', ANGRY: 'angry', FEARFUL: 'afraid', DISGUSTED: 'disgusted', SURPRISED: 'surprised' };

/**
 * The voice conversation: what to do with what the ears heard, and what the mouth says. Whether to reply,
 * to let a backchannel pass, to stop when talked over (by mood and stop words), and what was actually said.
 */
export class TalkModule implements NimbiModule {
  readonly id = 'brain.talk';
  readonly configSection = 'talk';
  readonly provides = ['talk'];
  // the language model makes the replies: without it there is no conversation and this module provides nothing.
  // Without speech she answers in text only; without hearing she does not listen. Nothing stands in for them.
  readonly wants = ['persona', 'mood', 'llm', 'hearing', 'speech', 'memory', 'tts'];
  private readonly now: () => number;

  private readonly random: () => number;

  constructor(opts: { now?: () => number; random?: () => number } = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(talkConfigSchema, ctx.config, 'talk');
    // replies in a call; text and speaking first may have their own ([llm] jobs: talk, text, initiative)
    const model = modelFor(ctx.services, 'talk');
    if (!model) {
      ctx.log.warn('the conversation is off: no language model (set llm.dialogue in the config)');
      return;
    }
    const { persona, lang, settings } = ctx.services.get('persona');
    if (!lang.heard) throw new Error(`the language pack "${lang.code}" has no [heard] (stop words, backchannels), which the voice conversation needs`);
    const words = new Words(lang.heard);
    const mood = ctx.services.get('mood');
    const hearing: HearingService | null = ctx.services.has('hearing') ? ctx.services.get('hearing') : null;
    const speech: SpeechService | null = ctx.services.has('speech') ? ctx.services.get('speech') : null;
    const { bus, log } = ctx;
    const now = this.now;
    const b = cfg.bargein;
    const say = (m: string) => log.info(m);
    const memory = ctx.services.has('memory') ? ctx.services.get('memory') : undefined;

    const makeDialogue = () =>
      new Dialogue(model, {
        persona,
        lang,
        settings: { ...settings, ...cfg },
        models: { text: modelFor(ctx.services, 'text'), initiative: modelFor(ctx.services, 'initiative'), person: (who) => personModel(ctx.services, who) },
      });
    const dialogue = makeDialogue();
    const sources: ContextSource[] = [];
    const proactiveSources: ProactiveSource[] = [];
    /** Laughter: noted with the next reply, and put into the conversation after she finishes talking. */
    const tone = { note: '', laughedWhileSpeaking: false };
    /** Joins what the sources give: notes in order, other fields from the last that has them. */
    const merge = async (first: string, parts: (() => Promise<ReplyContext | undefined> | ReplyContext | undefined)[]) => {
      let out: ReplyContext = {};
      let note = first;
      for (const p of parts) {
        const c = await p();
        if (!c) continue;
        note += c.note ?? '';
        out = { ...out, ...c };
      }
      out.note = note || undefined;
      return Object.values(out).some((v) => v !== undefined) ? out : undefined;
    };
    const context = (said: string) => merge(tone.note, sources.map((s) => () => s(said)));
    const proactiveContext = (kind: ProactiveKind) => merge('', proactiveSources.map((s) => () => s(kind)));

    const mark = speakers(lang).line;
    const judge = new BargeInJudge(b, words, () => mood.value);
    // asleep (dozing in a call; 2026-11-26)
    const sleep = () => (ctx.services.has('sleep') ? ctx.services.get('sleep') : null);
    /** Says replies aloud: there only when speech is (else she answers in text only). */
    let spoken: Talker | null = null;
    const interrupt = () => {
      spoken?.interrupt();
      speech?.clear();
    };

    // ---- the voice conversation: only with a mouth (speech); hearing adds listening ----
    if (speech) {
      const talker = new Talker({
        dialogue,
        speech,
        log: say,
        fallbackLine: persona.dialogue.fallbackLine,
        styleOf: (_text, move) => persona.delivery[move],
        onFeeling: (m) => {
          bus.emit('brain.feeling', { mood: m });
          bus.emit('body.feeling', { feeling: m });
        },
        lookahead: cfg.lookahead,
        // when the owner is already talking again, she waits, unless in high spirits
        canStart: () => !(hearing?.speaking && mood.value < b.talkOverMood),
        context,
        proactiveContext,
        pauseAfter: (prev) => pauseAfter(prev, cfg.pauseMs, { trailingOff: words.trailingOff, clause: lang.sentences.clause }),
        onTurnDone: (e) => {
          // she was laughed at while talking: say so in the conversation once she is done
          if (tone.laughedWhileSpeaking) {
            tone.laughedWhileSpeaking = false;
            dialogue.push({ role: 'user', text: persona.dialogue.laughed });
          }
          const h = e.header;
          bus.emit('brain.said', { said: e.said, proactive: e.proactive, move: h?.move, mood: h?.mood, wait: h?.wait, act: h?.act, via: 'voice' });
        },
        // what was said goes into the log, and the reply points back to what it answered
        onSpoken: (e) => memory?.said({ text: e.text, interrupted: e.interrupted, header: e.header?.found ? { move: e.header.move, mood: e.header.mood } : undefined, startedAt: e.startedAt, endedAt: e.endedAt }),
        takeUserId: () => memory?.takeUserId(),
        now,
      });

      // ---- barge-in ----
      let startedAt = 0;
      let lastPartialText = '';
      const wall = () => now() - startedAt;
      const apply = (acts: Action[], why: string) => {
        for (const a of acts) {
          if (a.do === 'duck') {
            speech.duck(b.duckGainDb, b.duckRampMs);
            say(`[barge-in] lowered the volume (${Math.round(wall())}ms after they started; ${why})`);
          } else if (a.do === 'restore') {
            speech.restore(b.restoreRampMs);
            say(`[barge-in] kept going and brought the volume back (${why})`);
          } else {
            interrupt();
            speech.restore(b.restoreRampMs);
            const label = { explicit: 'stop word', sustained: 'talked over', forced: 'stop word (always stops)' }[a.reason];
            say(`[barge-in] stopped: ${label} (${Math.round(wall())}ms after they started; ${why})`);
          }
        }
        if (judge.state !== 'watching' && judge.state !== 'ducked') hearing?.unwatch();
      };

      bus.on('hear.start', ({ at }) => {
        startedAt = at;
        lastPartialText = '';
        apply(judge.speechStart(speech.playing), '');
        if (judge.state === 'watching') hearing?.watch(0);
      });
      bus.on('hear.tick', ({ at, watchedMs }) => {
        let elapsed = watchedMs ?? 0;
        if (judge.state === 'listening' && speech.playing) {
          // she started talking while they were talking (in high spirits she talks over them): from here on,
          // whether she stops is judged, counting from when she started
          startedAt = at;
          lastPartialText = '';
          elapsed = 0;
          hearing?.watch();
          apply(judge.speechStart(true), '');
          say(`[barge-in] started talking while they talk (mood ${mood.value}); judging from here whether to stop`);
        }
        if (judge.state !== 'watching' && judge.state !== 'ducked') return;
        apply(judge.tick(elapsed, wall()), lastPartialText ? `"${lastPartialText}"` : 'no transcript yet');
      });
      bus.on('hear.partial', ({ text, audioMs, ms, at, again }) => {
        if (!again) lastPartialText = text;
        apply(judge.partial(text, audioMs, wall(), at), again ? `"${text}"` : `"${text}" in ${Math.round(ms)}ms`);
      });

      // ---- the early reply: started at a pause, played only if the end turns out the same ----
      let earlyText: string | null = null;
      const laughed = (h: { event?: string; text: string }) => h.event === 'Laughter' || words.isLaughter(h.text);
      bus.on('hear.early', (e) => {
        // no reply to a stop word; a backchannel only while she is quiet (she answers it then)
        const kind = judge.classify(e.text, e.durationMs);
        if (kind !== 'turn' && !(kind === 'backchannel' && !speech.playing)) return;
        earlyText = e.text;
        tone.note = laughed(e) ? persona.dialogue.laughing : '';
        talker.prepare(e.text);
      });
      bus.on('hear.early-dropped', () => {
        if (earlyText !== null) talker.cancelPrepared();
        earlyText = null;
      });

      // ---- the end of an utterance ----
      const ended = new Map<number, { duringSpeech: boolean; endWall: number; early: string | null; timing?: HeardTiming }>();
      bus.on('hear.stop', ({ id, at, voiceEndedAt }) => {
        ended.set(id, { duringSpeech: judge.state !== 'listening' && judge.state !== 'idle', endWall: at - startedAt, early: earlyText, timing: { voiceEndedAt, stopAt: at } });
        earlyText = null;
      });
      const done = (kind: HeardKind, text: string, durationMs: number, duringSpeech: boolean, laugh: boolean) => {
        bus.emit('brain.heard', { kind, text, durationMs, duringSpeech, laughed: laugh, via: 'voice' });
        talker.resume(); // a reply that waited while they talked
      };
      bus.on('hear.failed', ({ id, message, durationMs }) => {
        const u = ended.get(id);
        ended.delete(id);
        if (u?.early) talker.cancelPrepared();
        say(`speech recognition failed: ${message}`);
        apply(judge.speechEnd('', durationMs, u?.endWall ?? 0, now()).actions, 'recognition failed');
        done('dropped', '', durationMs, false, false);
      });
      // ---- sounds she may react to: a cough, a sneeze, crying (2026-11-26, the owner: reacting to what happens) ----
      // Put into the conversation as their line, so she answers as she likes; less likely right after another one.
      let soundAt = -Infinity;
      const reactToSound = (event: string | undefined, who?: { id: string; name: string }): boolean => {
        const line = event ? persona.dialogue.sounds[event] : undefined;
        if (!line || talker.busy || talker.preparing || speech.playing || hearing?.speaking) return false;
        const sw = persona.dialogue.soundChance;
        const stage = memory?.stageIndex(who?.id) ?? 0;
        const again = now() - soundAt < 300_000;
        const p = sigmoid(sw.bias + sw.closeness * stage + (again ? sw.again : 0));
        const yes = this.random() < p;
        say(`  heard ${who ? `${who.name}'s ` : ''}${event} (closeness ${stage}${again ? ', reacted to one lately' : ''} -> ${Math.round(p * 100)}%): ${yes ? 'reacting' : 'letting it pass'}`);
        if (!yes) return false;
        soundAt = now();
        talker.hear(who ? mark(who.name, line) : line, undefined, who?.id);
        return true;
      };

      // asleep (dozing in a call; 2026-11-26): what she hears may wake her; else she answers nothing
      const sleeping = (who?: { id: string; name: string }, h?: { voicedMs: number }) => {
        const sl = sleep();
        if (!sl?.asleep) return false;
        // only something said counts as calling her (not a cough or a breath)
        if (h && h.voicedMs >= b.minSpeechMs && sl.called(who?.id, `${who ? who.name : 'the owner'} talking to her`)) return false;
        return true;
      };
      /** Whether she did not catch a line: only while woken and groggy. */
      const missed = (who: string): boolean => {
        if (sleep()?.state !== 'groggy') return false;
        const p = persona.dialogue.missChance;
        if (this.random() >= p) return false;
        say(`  did not catch what ${who} said (groggy, ${Math.round(p * 100)}%)`);
        return true;
      };
      bus.on('hear.end', async (h) => {
        const u = ended.get(h.id) ?? { duringSpeech: false, endWall: 0, early: null };
        ended.delete(h.id);
        if (sleeping(undefined, h)) {
          if (u.early) talker.cancelPrepared();
          done('dropped', '', h.durationMs, false, false);
          return;
        }
        const quick = h.quick;
        // a short sound is not dropped for being short (2026-11-28, the owner: a quick "うん" was thrown away and
        // taken as no answer); what it says decides (a sound with no words is noise and passes below)
        const loudEnough = h.peakDb >= b.keepShortAboveDb;
        const end = judge.speechEnd(quick.text, h.durationMs, u.endWall, now());
        apply(end.actions, `"${quick.text}"`);
        let kind: UtteranceKind = end.kind;
        let text = quick.text;
        if (kind === 'turn' || kind === 'stop_command') {
          // the reply uses the accurate transcript, and the kind is decided again from it (the fast stage
          // sometimes hears "うん" as "あん" and makes it an utterance)
          try {
            if (hearing) text = (await hearing.accurate(h.id)).text;
          } catch (e) {
            if (u.early) talker.cancelPrepared();
            say(`speech recognition failed: ${e instanceof Error ? e.message : String(e)}`);
            apply(judge.speechEnd('', h.durationMs, u.endWall, now()).actions, 'recognition failed');
            done('dropped', '', h.durationMs, false, false);
            return;
          }
          kind = judge.classify(text, h.durationMs);
        }
        const replies = kind === 'turn' || kind === 'backchannel';
        const early = u.early !== null ? (replies && text === u.early ? 'used' : 'missed') : 'none';
        if (u.early !== null && early !== 'used') talker.cancelPrepared();
        const laugh = laughed({ event: h.tags?.event, text });
        if ((kind === 'turn' || kind === 'backchannel' || kind === 'stop_command') && text.trim())
          memory?.heard({ text, kind, source: 'voice', durationMs: h.durationMs, voice: { emotion: h.tags?.emotion, event: h.tags?.event } });
        // not a word ("あ" alone): not shown, unless it was clearly loud (laughter with no words still counts below)
        const ignored = kind === 'noise' && (!loudEnough || !text);
        if (!ignored) {
          const tags = [laugh ? 'laughing' : h.tags?.event && !['Speech', 'Unknown'].includes(h.tags.event) ? h.tags.event : '', EMOTION[h.tags?.emotion ?? ''] ?? ''].filter(Boolean).join(', ');
          const line = `${h.quiet ? '[quiet] ' : ''}owner (${kind}, ${Math.round(h.durationMs)}ms, voice ${h.avgDb.toFixed(0)}dB) "${text}"${tags ? ` [${tags}]` : ''}`;
          if (kind === 'turn' || kind === 'stop_command') say(`${line} (${h.fromEarly ? 'the early transcript' : `quick "${quick.text}" in ${Math.round(quick.ms)}ms`})`);
          else say(`${line}${u.duringSpeech ? '' : ' (let pass)'}`);
        } else say(`  a sound with no words passed (${Math.round(h.voicedMs)}ms voiced, peak ${h.peakDb.toFixed(0)}dB${text ? `, "${text}"` : ''})`);

        // laughter: while she talks, it goes into the conversation when she is done; laughter alone while
        // she is quiet gets a reply
        if (laugh && kind !== 'turn') {
          if (u.duringSpeech || talker.busy || speech.playing) tone.laughedWhileSpeaking = true;
          else if (!text.trim()) talker.hear(persona.dialogue.laughed);
        }
        // she may not catch it: noisy, tired, or groggy (2026-11-26, the owner)
        const miss = kind === 'turn' && !!text.trim() && missed('the owner');
        if (text.trim() && !miss) {
          if (kind === 'turn') {
            tone.note = laugh ? persona.dialogue.laughing : '';
            talker.hear(text, u.timing);
          }
          // a backchannel while she talks passes; said while she is quiet, she answers so the talk goes on
          else if (kind === 'backchannel' && !u.duringSpeech && !talker.busy && !speech.playing) talker.hear(text);
        }
        done(ignored || miss ? 'dropped' : kind, text, h.durationMs, u.duringSpeech, laugh);
        // a sound with no words to answer (a cough, a sneeze): she may react
        if (kind !== 'turn' && !u.duringSpeech) reactToSound(h.tags?.event);
      });


      // ---- someone else in the call (2026-11-25) ----
      // Kept under their id and marked with their name. A turn gets a reply when she is free (she may stay quiet:
      // talk not meant for her); while she or the owner is talking it only goes into the conversation.
      // Their backchannels and short sounds pass. They cannot stop her (only the owner's voice can, for now).
      bus.on('hear.other', (h) => {
        if (sleeping({ id: h.userId, name: h.name }, h.text.trim() ? h : undefined)) return;
        const text = h.text.trim();
        const kind = text ? judge.classify(text, h.durationMs) : 'noise';
        if (kind !== 'turn') reactToSound(h.tags?.event, { id: h.userId, name: h.name });
        if (!text) return;
        if (kind === 'noise') return;
        const laugh = laughed({ event: h.tags?.event, text });
        const free = !talker.busy && !talker.preparing && !speech.playing && !hearing?.speaking;
        say(`${h.name} (${kind}, ${Math.round(h.durationMs)}ms, voice ${h.avgDb.toFixed(0)}dB) "${text}"${laugh ? ' [laughing]' : ''}${kind === 'turn' && !free ? ' (into the conversation)' : kind !== 'turn' ? ' (let pass)' : ''}`);
        memory?.heard({ text, kind, source: 'voice', durationMs: h.durationMs, speakerId: h.userId, name: h.name, voice: { emotion: h.tags?.emotion, event: h.tags?.event } });
        if (kind === 'backchannel') return;
        if (missed(h.name)) return;
        const line = mark(h.name, text);
        if (free) talker.hear(line, undefined, h.userId);
        else dialogue.push({ role: 'user', text: line });
      });
      spoken = talker;
    } else log.warn('speaking aloud is off: no speech (she answers in text only)');

    const chat =(text: string, from?: string) => {
      const name = from ? (settings.speakerNames[from] ?? from) : undefined;
      say(`${name ?? 'owner'} (text) "${text}"`);
      tone.note = '';
      memory?.heard({ text, kind: 'turn', source: 'text', durationMs: 0, speakerId: from });
      bus.emit('brain.heard', { kind: 'turn', text, durationMs: 0, duringSpeech: false, laughed: false, via: 'text' });
      // marked with the name, so the reply model does not take them for the owner
      spoken?.hear(name ? mark(name, text) : text, undefined, from);
    };
    const service: TalkService = {
      get busy() {
        return spoken?.busy ?? false;
      },
      hear: (text) => spoken?.hear(text),
      speakUp: (kind) => !sleep()?.away && (spoken?.speakUp(kind) ?? false),
      interrupt,
      forget: () => (spoken ? spoken.forget() : dialogue.clear()),
      addContext: (s) => {
        sources.push(s);
      },
      addProactiveContext: (s) => {
        proactiveSources.push(s);
      },
      textContext: (said) => {
        tone.note = '';
        return context(said);
      },
      proactiveContext,
      chat: (text, from) => chat(text, from),
      dialogue,
      newDialogue: makeDialogue,
      get lines() {
        return dialogue.lines.map((u) => ({ role: u.role, text: u.text }));
      },
      yieldMs: () => ({ general: judge.needMs(false), stopWord: judge.needMs(true) }),
    };
    ctx.services.provide('talk', service);

    if (cfg.warmup) {
      const tts = ctx.services.has('tts') ? ctx.services.get('tts') : null;
      void (async () => {
        const t0 = performance.now();
        const [m, v] = await Promise.allSettled([dialogue.warmup(), tts && lang.warmupText ? tts.synth({ text: lang.warmupText, move: 'react' }) : Promise.resolve(null)]);
        const ok = (r: PromiseSettledResult<unknown>, none: string) =>
          r.status === 'rejected' ? `failed (${r.reason instanceof Error ? r.reason.message : String(r.reason)})` : r.value === null ? none : 'OK';
        say(`warm-up: language model ${ok(m, 'OK')}, speech ${ok(v, 'skipped')} (${Math.round(performance.now() - t0)} ms)`);
      })();
    }

    ctx.commands.register({
      name: 'stop',
      summary: 'stop talking now',
      permission: 'control',
      run: ({ out }) => {
        interrupt();
        out('stopped');
      },
    });
    ctx.commands.register({
      name: 'forget',
      summary: 'forget the conversation so far (start over)',
      permission: 'control',
      run: ({ out }) => {
        if (spoken) spoken.forget();
        else dialogue.clear();
        out('forgot the conversation');
      },
    });
    // saying things aloud: only with speech
    if (speech) {
      const mouth = speech;
      ctx.commands.register({
        name: 'chat',
        usage: 'chat <text>',
        summary: 'say something to her in text instead of voice (she answers aloud)',
        permission: 'talk',
        run: ({ args }) => {
          const text = args.join(' ').trim();
          if (!text) throw new Error('wants something to say');
          chat(text);
        },
      });
      /** Says lines as they are, in one take (talking over her stops it as it stops a reply). */
      const sayLines = async (lines: { text: string; move?: string }[]) => {
        const take = mouth.take();
        for (const l of lines) await take.add({ text: l.text, move: l.move, style: l.move ? persona.delivery[l.move] : undefined });
        await take.settled();
      };
      ctx.commands.register({
        name: 'move',
        usage: 'move <move> <text>',
        summary: 'say a sentence with the delivery of a move (and its voice, if one is set for it)',
        permission: 'control',
        run: async ({ args, out }) => {
          const [move = '', ...rest] = args;
          const text = rest.join(' ').trim();
          const moves = Object.keys(persona.delivery);
          if (!persona.delivery[move] || !text) throw new Error(`wants a move (${moves.join(', ')}) and a sentence`);
          await sayLines([{ text, move }]);
          out(`said it as ${move}`);
        },
      });
      ctx.commands.register({
        name: 'talk',
        summary: 'say a long talk (about 25 s); talk over her to try how she stops',
        permission: 'control',
        run: async ({ out }) => {
          const lines = persona.check?.longTalk;
          if (!lines) throw new Error('the persona has no [check] longTalk');
          out(`saying ${lines.length} sentences`);
          await sayLines(lines.map((text) => ({ text })));
        },
      });
      ctx.commands.register({
        name: 'claude',
        usage: 'claude <text>',
        summary: 'Claude says something to her in text (kept as Claude, not the owner; she answers aloud)',
        permission: 'talk',
        run: ({ args }) => {
          const text = args.join(' ').trim();
          if (!text) throw new Error('wants something to say');
          chat(text, 'claude');
        },
      });
    }
  }

  async stop(): Promise<void> {}
}
