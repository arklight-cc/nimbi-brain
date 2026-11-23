/**
 * Memory: the conversation log, and what she remembers from it.
 * Every utterance, hers and the owner's, aloud and in text, goes into one log (log.db). Memory (memory.db) is
 * made from that log in the background: extraction, then vectors and organizing. Both databases have the old bot's
 * tables, so its files open as they are. What goes with a reply is the recall module's (recallModule.ts).
 */
import { join } from 'node:path';
import { parseSection, z, type EmbedService, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import { personaTraits } from '../dialogue/prompt.ts';
import { extractPending, memoryWords, type ExtractReport, type MemoryWords } from './extract.ts';
import { ConversationLog, type AssistantTurn, type UserTurn } from './log.ts';
import { organizeMemories } from './organize.ts';
import { midTermEvents, midTermOverflow } from './recall.ts';
import { MemoryStore, type EventRow } from './store.ts';
import { embeddingModelId, syncVectors } from './vectors.ts';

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
    /** Recall before replying (long-term: the merged texts; mid-term: events of this call that fell out of the conversation). */
    recall: z.boolean().default(true),
    /**
     * The mid-term's limit (characters). Over it, the oldest events down to midKeepChars are merged into long-term
     * memory, and leave the mid-term once merged (decided 2026-11-18).
     */
    midChars: z.number().int().positive().default(1500),
    midKeepChars: z.number().int().nonnegative().default(1000),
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
  readonly settings: MemoryConfig;
  /** The persona's and language pack's memory texts (null when they lack them). */
  readonly words: MemoryWords | null;
  /** Keeps something said to her. The first of several answered together is the one a reply points back to. */
  heard(t: HeardTurn): void;
  /** Keeps something she said, and returns its number in the log. */
  said(t: AssistantTurn): number | undefined;
  /** The log number of what the reply answers (the oldest, when several were answered together). Forgotten once taken. */
  takeUserId(): number | undefined;
  /** The conversation going on now (null when nobody has spoken for a while: it is over). */
  currentSession(): string | null;
  /** The mid-term: this call's events from lines no longer in the conversation the model sees, not yet in long-term memory. */
  midTerm(): EventRow[];
  /** The embedding model in use, with its weights (null without embeddings, or before they load). */
  modelId(): Promise<string | null>;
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
  readonly wants = ['llm', 'embed'];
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
    const { persona, lang, settings } = ctx.services.get('persona');
    let words: MemoryWords | null = null;
    try {
      words = memoryWords(persona, lang);
    } catch (e) {
      out.warn(`memory: ${e instanceof Error ? e.message : String(e)}, so nothing is extracted or recalled`);
    }
    const embed: EmbedService | null = ctx.services.has('embed') ? ctx.services.get('embed') : null;
    let model: string | null = null;
    let embedOff = false;
    /** null without embeddings, or when they could not load (said once). */
    const modelId = async () => {
      if (!embed || embedOff) return null;
      try {
        if (!model) model = await embeddingModelId(embed);
        return model;
      } catch (e) {
        embedOff = true;
        out.warn(`memory is not searched (embeddings are off; extraction goes on): ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    };
    /** The oldest line still in the conversation the model sees (Infinity when none). */
    const oldestRawId = () => {
      const talk = ctx.services.has('talk') ? ctx.services.get('talk') : null;
      return talk?.dialogue.lines.find((l) => l.id !== undefined)?.id ?? Number.POSITIVE_INFINITY;
    };
    let pendingUserId: number | undefined;
    let tick = () => {};

    const self = this;
    const service: MemoryService = {
      get log() {
        return self.log;
      },
      get store() {
        return self.store;
      },
      settings: cfg,
      words,
      heard: (t) => {
        const id = save((l) => {
          const endedAt = now();
          const { durationMs, ...rest } = t;
          return l.addUser({ ...rest, speakerId: t.speakerId ?? cfg.ownerId, startedAt: endedAt - Math.round(durationMs), endedAt });
        });
        if (id !== undefined && pendingUserId === undefined) pendingUserId = id;
        tick();
      },
      said: (t) => {
        const id = save((l) => l.addAssistant(t));
        tick();
        return id;
      },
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
      midTerm: () => {
        const sid = service.currentSession() ?? self.log?.sessionId;
        return sid && self.store ? midTermEvents(self.store, sid, oldestRawId()) : [];
      },
      modelId,
    };
    ctx.services.provide('memory', service);

    // ---- in the background: extraction, then vectors and organizing ----
    const llm = ctx.services.has('llm') ? ctx.services.get('llm').forRole('extract') : null;
    const log = this.log;
    const store = this.store;
    let runAll = () => {};
    if (log && store && llm && words && cfg.autoExtract) {
      const w = words;
      const signal = this.ac.signal;
      let running = false;
      /** The mid-term events past its limit (they go into long-term memory). */
      const overflow = () => {
        const sid = service.currentSession();
        return sid ? midTermOverflow(w, midTermEvents(store, sid, oldestRawId()), cfg.midChars, cfg.midKeepChars) : [];
      };
      // vectors for new events, then organizing; behind the conversation, one at a time
      let queue = Promise.resolve();
      const fillVectors = () =>
        (queue = queue.then(async () => {
          if (!embed || signal.aborted) return;
          const id = await modelId();
          if (!id) return;
          try {
            const r = await syncVectors(store, embed, id, { signal });
            if (r.added) out.info(`made ${r.added} vectors to search memory by (${r.modelId})`);
            if (r.activated) out.info(`memory is searched with ${r.modelId} from now on`);
          } catch (e) {
            if (!signal.aborted) out.warn(`cannot make the vectors to search memory by (trying again later): ${e instanceof Error ? e.message : String(e)}`);
            return;
          }
          try {
            // into long-term memory go the events of conversations that ended, and in this call only what
            // overflowed the mid-term (decided 2026-11-18); the rest of this call is given as the mid-term
            const sid = service.currentSession();
            const send = overflow();
            const ids = new Set(send.map((e) => e.id));
            const o = await organizeMemories(w, llm, store, embed, id, { signal, batch: true, only: (e) => e.session_id !== sid || ids.has(e.id) });
            if (send.length) out.info(`the mid-term was over ${cfg.midChars} characters, so ${send.length} older events went into long-term memory`);
            if (o.joined + o.newStories + o.rebuilt.length + o.removed)
              out.info(
                `organized memory (${o.joined} into a story, ${o.newStories} new stories${o.newKinds.length ? `, new kinds ${o.newKinds.join(', ')}` : ''}, merged again: ${o.rebuilt.length ? o.rebuilt.join(', ') : 'none'})`,
              );
          } catch (e) {
            if (!signal.aborted) out.warn(`cannot organize memory (trying again later): ${e instanceof Error ? e.message : String(e)}`);
          }
        }));
      /** all: vectors and organizing even when nothing new was extracted (at start and every minute: ended calls go into long-term memory). */
      const run = async (all: boolean) => {
        if (running || signal.aborted) return;
        running = true;
        let added = false;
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
          added = reports.some((r) => r.events.length > 0);
        } catch (e) {
          if (!signal.aborted) out.warn(`could not extract memories (trying again later): ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          running = false;
        }
        // vectors for new events, ended calls organized, the mid-term's overflow into long-term memory (no model call when nothing to do)
        if (all || added || overflow().length > 0) await fillVectors();
      };
      // at start: what an earlier run left (stopped before extracting or organizing, ...)
      {
        const sid = service.currentSession();
        let ended = 0;
        let going = 0;
        for (const s of log.sessions(50)) {
          const n = log.turnsAfter(s.id, store.progress(s.id)).reduce((t, x) => t + [...x.text].length, 0);
          if (s.id === sid) going += n;
          else ended += n;
        }
        const left = store.unorganizedEvents();
        const endedEvents = left.filter((e) => e.session_id !== sid).length;
        const goingEvents = left.length - endedEvents;
        if (ended || endedEvents) out.info(`left from earlier calls: ${ended} characters not extracted, ${endedEvents} events not in long-term memory; doing it now`);
        if (going || goingEvents) out.info(`left from the call going on: ${going} characters not extracted, ${goingEvents} mid-term events; going on with them`);
      }
      void run(true);
      this.interval = setInterval(() => void run(true), 60_000);
      this.interval.unref?.();
      // after every line kept: whether enough piled up, or the mid-term overflows
      tick = () => void run(false);
      runAll = () => void run(true);
      out.info(`memory: ${memPath} (extracted when a conversation ends, or when ${cfg.extractChars} characters pile up${cfg.recall ? `; recalled before replying, mid-term up to ${cfg.midChars} characters` : ''})`);
    } else if (cfg.autoExtract && log && store && words && !llm) out.warn('memory: no model for extraction (llm), so nothing new is remembered');

    // a call ended (the owner left, goodbye): the next utterance starts a new conversation, and what is left goes into long-term memory now
    ctx.bus.on('brain.call-ended', ({ why }) => {
      if (!self.log?.sessionId) return;
      self.log.endSession();
      pendingUserId = undefined;
      out.info(`the conversation ends (${why}); what is left of it goes into long-term memory`);
      runAll();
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
