/**
 * Memory: the conversation log, and what she remembers from it.
 * Every utterance, hers and the owner's, aloud and in text, goes into one log (log.db). Memory (memory.db) is
 * made from that log in the background. Both databases have the old bot's tables, so its files open as they are.
 */
import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import { personaTraits } from '../dialogue/prompt.ts';
import { extractPending, memoryWords, type ExtractReport } from './extract.ts';
import { ConversationLog, type AssistantTurn, type UserTurn } from './log.ts';
import { MemoryStore } from './store.ts';

export const memoryConfigSchema = z
  .object({
    /** Keep the conversation log (the raw text of the conversation; no audio). */
    saveLog: z.boolean().default(true),
    /** After this long with nobody speaking, the next utterance starts a new conversation (session). */
    sessionGapMinutes: z.number().positive().default(30),
    /** The name conversations are filed under. The old bot used its voice channel's id: set that to go on with an old log. */
    channelId: z.string().default('default'),
    /** The owner's id in the log and in closeness. The old bot used the owner's Discord id. */
    ownerId: z.string().default('owner'),
    /** Take what to remember out of the log, in the background. */
    autoExtract: z.boolean().default(true),
    /**
     * When: a conversation ended (sessionGapMinutes of quiet, or the call ended), or this many characters not yet
     * extracted piled up. Keep it below talk.historyChars - talk.historyDropChars, so nothing falls out of the
     * conversation the model sees before it is extracted.
     */
    extractChars: z.number().int().positive().default(600),
    /** Each event also gets her feeling about it (one sentence, her view). */
    feelings: z.boolean().default(true),
  })
  .strict();
export type MemoryConfig = z.output<typeof memoryConfigSchema>;

/** What the owner (or someone else in the call) said, to be kept. */
export type HeardTurn = Omit<UserTurn, 'startedAt' | 'endedAt'> & { durationMs: number };

export interface MemoryService {
  /** The log (null when it is off or could not be opened). */
  readonly log: ConversationLog | null;
  /** Memory (null when it could not be opened). */
  readonly store: MemoryStore | null;
  /** The owner's id in the log. */
  readonly ownerId: string;
  /** Keeps something said to her. The first of several answered together is the one a reply points back to. */
  heard(t: HeardTurn): void;
  /** Keeps something she said, and returns its number in the log. */
  said(t: AssistantTurn): number | undefined;
  /** The log number of what the reply answers (the oldest, when several were answered together). Forgotten once taken. */
  takeUserId(): number | undefined;
  /** The conversation going on now (null when nobody has spoken for a while: it is over). */
  currentSession(): string | null;
}

declare module '@arklight/nimbi-kernel' {
  interface NimbiServices {
    memory: MemoryService;
  }
}

export class MemoryModule implements NimbiModule {
  readonly id = 'brain.memory';
  readonly configSection = 'memory';
  readonly provides = ['memory'];
  readonly needs = ['persona'];
  readonly wants = ['llm'];
  private readonly ac = new AbortController();
  private interval: ReturnType<typeof setInterval> | null = null;
  private log: ConversationLog | null = null;
  private store: MemoryStore | null = null;
  private readonly now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(memoryConfigSchema, ctx.config, 'memory');
    const { log: out } = ctx;
    const now = this.now;
    const gapMs = cfg.sessionGapMinutes * 60_000;
    const logPath = join(ctx.dataDir, 'log.db');
    if (cfg.saveLog) {
      try {
        this.log = await ConversationLog.open(logPath, { channelId: cfg.channelId, sessionGapMs: gapMs, now });
        out.info(`conversation log: ${logPath}${this.log.sessionId ? ` (going on with ${this.log.sessionId} from a little while ago)` : ''}`);
      } catch (e) {
        out.warn(`cannot open the conversation log (going on without it): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const memPath = join(ctx.dataDir, 'memory.db');
    try {
      this.store = await MemoryStore.open(memPath);
    } catch (e) {
      out.warn(`cannot open memory (going on without it): ${e instanceof Error ? e.message : String(e)}`);
    }
    const save = <T>(f: (l: ConversationLog) => T): T | undefined => {
      if (!this.log) return undefined;
      try {
        return f(this.log);
      } catch (e) {
        out.warn(`could not write to the conversation log: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      }
    };
    let pendingUserId: number | undefined;

    const self = this;
    const service: MemoryService = {
      get log() {
        return self.log;
      },
      get store() {
        return self.store;
      },
      ownerId: cfg.ownerId,
      heard: (t) => {
        const id = save((l) => {
          const endedAt = now();
          const { durationMs, ...rest } = t;
          return l.addUser({ ...rest, speakerId: t.speakerId ?? cfg.ownerId, startedAt: endedAt - Math.round(durationMs), endedAt });
        });
        if (id !== undefined && pendingUserId === undefined) pendingUserId = id;
      },
      said: (t) => save((l) => l.addAssistant(t)),
      takeUserId: () => {
        const id = pendingUserId;
        pendingUserId = undefined;
        return id;
      },
      currentSession: () => {
        const id = self.log?.sessionId;
        const at = self.log?.lastAt;
        return id && at != null && now() - at < gapMs ? id : null;
      },
    };
    ctx.services.provide('memory', service);

    // ---- in the background: extraction ----
    const { persona, lang, settings } = ctx.services.get('persona');
    const llm = ctx.services.has('llm') ? ctx.services.get('llm').forRole('extract') : null;
    const log = this.log;
    const store = this.store;
    let tick = () => {};
    if (log && store && llm && cfg.autoExtract) {
      const w = memoryWords(persona, lang);
      const signal = this.ac.signal;
      let running = false;
      const run = async (all: boolean) => {
        if (running || signal.aborted) return;
        running = true;
        try {
          const reports = await extractPending(w, llm, log, store, {
            extractChars: cfg.extractChars,
            sessionGapMs: gapMs,
            signal,
            now: now(),
            // the last topic may still be going on: it waits for the next time
            holdLastTopic: true,
            character: cfg.feelings ? personaTraits(persona, settings) : undefined,
          });
          for (const r of reports) out.info(describeExtract(r));
        } catch (e) {
          if (!signal.aborted) out.warn(`could not extract memories (trying again later): ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          running = false;
        }
        void all;
      };
      // at start: what an earlier run left (stopped before extracting, ...)
      {
        const sid = service.currentSession();
        let ended = 0;
        let going = 0;
        for (const s of log.sessions(50)) {
          const n = log.turnsAfter(s.id, store.progress(s.id)).reduce((t, x) => t + [...x.text].length, 0);
          if (s.id === sid) going += n;
          else ended += n;
        }
        if (ended) out.info(`left from earlier calls: ${ended} characters not extracted yet; extracting now`);
        if (going) out.info(`left from the call going on: ${going} characters not extracted yet; going on with it`);
      }
      void run(true);
      this.interval = setInterval(() => void run(true), 60_000);
      this.interval.unref?.();
      // after every line kept: whether enough piled up
      tick = () => void run(false);
      out.info(`memory: ${memPath} (extracted when a conversation ends, or when ${cfg.extractChars} characters pile up)`);
    } else if (cfg.autoExtract && log && store && !llm) out.warn('memory: no model for extraction (llm), so nothing new is remembered');
    const heard = service.heard;
    const said = service.said;
    service.heard = (t) => {
      heard(t);
      tick();
    };
    service.said = (t) => {
      const id = said(t);
      tick();
      return id;
    };

    // a call ended (the owner left, goodbye): the next utterance starts a new conversation, and what is left is extracted now
    ctx.bus.on('brain.call-ended', ({ why }) => {
      if (!self.log?.sessionId) return;
      self.log.endSession();
      pendingUserId = undefined;
      out.info(`the conversation ends (${why}); extracting what is left`);
      tick();
    });
  }

  async stop(): Promise<void> {
    this.ac.abort();
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    this.log?.close();
    this.store?.close();
    this.log = null;
    this.store = null;
  }
}

/** One line for the log: what was remembered. */
export function describeExtract(r: ExtractReport): string {
  const ev = r.events.map((e) => `"${e.topic}"${e.open ? ' (going on)' : ''}`).join(', ') || 'none';
  const mark = { added: '', updated: ' (changed)', candidate: ' (a guess, kept as a candidate)', promoted: ' (a guess, now confirmed)', same: '', ignored: '' } as const;
  const facts =
    r.facts
      .filter((f) => f.change !== 'same' && f.change !== 'ignored')
      .map((f) => `${f.subject === 'character' ? 'her own ' : ''}${f.key}=${f.short}${mark[f.change]}`)
      .join(', ') || 'none';
  const extra = [
    r.closed.length ? `${r.closed.length} stories over` : '',
    r.skipped.length ? `${r.skipped.length} parts not remembered` : '',
    r.dropped.length ? `${r.dropped.length} outputs dropped (${r.dropped.slice(0, 2).join('; ')})` : '',
    r.retried ? 'asked again for broken summary rules' : '',
    r.violations.length ? `${r.violations.length} rules still broken` : '',
  ].filter(Boolean);
  return `remembered (${r.turns} lines): events ${ev}; facts ${facts}${extra.length ? `; ${extra.join(', ')}` : ''}`;
}
