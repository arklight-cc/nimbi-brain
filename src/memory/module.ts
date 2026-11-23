/**
 * Memory: the conversation log, and what she remembers from it.
 * Every utterance, hers and the owner's, aloud and in text, goes into one log (log.db). Memory (memory.db) is
 * made from that log in the background. Both databases have the old bot's tables, so its files open as they are.
 */
import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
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
  readonly needs = [];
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

    // a call ended (the owner left, goodbye): the next utterance starts a new conversation
    ctx.bus.on('brain.call-ended', ({ why }) => {
      if (!self.log?.sessionId) return;
      self.log.endSession();
      pendingUserId = undefined;
      out.info(`the conversation ends (${why})`);
    });
  }

  async stop(): Promise<void> {
    this.log?.close();
    this.store?.close();
    this.log = null;
    this.store = null;
  }
}
