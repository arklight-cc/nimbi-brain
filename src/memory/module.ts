/**
 * Memory: the conversation log, and what she remembers from it.
 * Every utterance, hers and the owner's, aloud and in text, goes into one log (log.db). Memory (memory.db) is
 * made from that log in the background: extraction, then vectors and organizing. Both databases have the old bot's
 * tables, so its files open as they are. What goes with a reply is the recall module's (recallModule.ts).
 */
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parseSection, z, type EmbedService, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import { speakers } from '../dialogue/dialogue.ts';
import { personaTraits } from '../dialogue/prompt.ts';
import { assessPendingCloseness, closenessBlock, stageIndexOf } from './closeness.ts';
import { Backups } from './backup.ts';
import { exportCounts, readExport, type MemoryExport } from './exchange.ts';
import { registerMemoryCommands } from './commands.ts';
import { buildDiary, diaryBlock } from './diary.ts';
import { extractPending, memoryWords, type ExtractReport, type MemoryWords, type Plan } from './extract.ts';
import { ConversationLog, type AssistantTurn, type UserTurn } from './log.ts';
import { organizeMemories } from './organize.ts';
import { midTermEvents, midTermOverflow, topicNotebook } from './recall.ts';
import { MemoryStore, type EventRow } from './store.ts';
import { fill } from '../text.ts';
import { embeddingModelId, syncVectors } from './vectors.ts';
import { modelFor } from '../model.ts';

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
    /**
     * Closeness (2026-11-19): after each call a model looks back and moves the score; the stage's way of talking
     * goes with replies. Off: she talks as at the third stage (friends).
     */
    closeness: z.boolean().default(true),
    /**
     * Backup points made automatically (once a day, before going back to a point, before an import, before
     * vectors for a new embedding model): how many to keep. 0: none are made. Named points are always kept.
     */
    keepBackups: z.number().int().nonnegative().default(14),
  })
  .strict();
export type MemoryConfig = z.output<typeof memoryConfigSchema>;

/** What the owner (or someone else) said, to be kept. name: theirs as shown now (kept with their id). */
export type HeardTurn = Omit<UserTurn, 'startedAt' | 'endedAt'> & { durationMs: number; name?: string };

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
  /** The log number of what the reply answers in a place (the oldest, when several were answered together). Forgotten once taken. */
  takeUserId(place?: string): number | undefined;
  /** The conversation going on now (null when nobody has spoken for a while: it is over). */
  currentSession(): string | null;
  /** The mid-term: this call's events from lines no longer in the conversation the model sees, not yet in long-term memory. */
  midTerm(): EventRow[];
  /** The embedding model in use, with its weights (null without embeddings, or before they load). */
  modelId(): Promise<string | null>;
  /** The diary block for a reply: the last week, and days the question names. */
  diaryFor(ask: string): string;
  /** Who she is talking to and how close they are, for the person who said this (the owner when unmarked), or for personId. */
  closenessFor(said: string, personId?: string): string | undefined;
  /** The closeness stage with someone (default: the owner; 0: the most distant). */
  stageIndex(personId?: string): number;
  /** Everyone she knows: speaker id -> name (the persona's speakerNames and the people met; a channel's key -> its name). */
  names(): Record<string, string>;
  /** Remembers what a place is called (a channel's name, for the diary). */
  namePlace(place: string, name: string): void;
  /** Topic candidates not offered yet in this run (empty when none). */
  topics(): string;
  /** Promises not past (or only just: within two hours), soonest first; with someone, only theirs. */
  plans(withId?: string): Plan[];
  /** Keeps a promise (by hand, the plan command, or from extraction). */
  addPlan(p: Plan): void;
  /** Forgets one promise (by hand: the plan command, the GUI); false when there was none. */
  dropPlan(p: Pick<Plan, 'with' | 'what' | 'at'>): boolean;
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
  readonly wants = ['persona', 'llm', 'embed'];
  private readonly ac = new AbortController();
  private interval: ReturnType<typeof setInterval> | null = null;
  private log: ConversationLog | null = null;
  private store: MemoryStore | null = null;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(opts: { now?: () => number; random?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(memoryConfigSchema, ctx.config, 'memory');
    const { log: out } = ctx;
    const now = this.now;
    const gapMs = cfg.sessionGapMinutes * 60_000;
    const logPath = join(ctx.dataDir, 'log.db');
    const memPath = join(ctx.dataDir, 'memory.db');
    const backups = new Backups(join(ctx.dataDir, 'backups'), { keepAuto: cfg.keepBackups, now });
    // going back to a point asked for (memory restore): now, while the databases are closed
    const restoreId = backups.takeRestore();
    if (restoreId) {
      const point = backups.find(restoreId);
      if (!point) out.warn(`cannot go back to the point "${restoreId}": it is gone`);
      else {
        try {
          const before = backups.createFromFiles({ log: logPath, memory: memPath }, { auto: 'before-restore' });
          backups.restoreFiles(point, { log: logPath, memory: memPath });
          out.info(`went back to the point ${point.id} (the state just before is the point ${before.id})`);
        } catch (e) {
          out.warn(`could not go back to the point ${point.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    // an import asked for (memory import): the state just before is kept as a point, then new databases get the export
    let importing: MemoryExport | null = null;
    const importFile = backups.takeImport();
    if (importFile) {
      try {
        importing = readExport(importFile);
        const before = backups.createFromFiles({ log: logPath, memory: memPath }, { auto: 'before-import' });
        for (const f of [logPath, memPath]) for (const ext of ['', '-wal', '-shm']) rmSync(f + ext, { force: true });
        out.info(`importing ${exportCounts(importing)} (the state just before is the point ${before.id})`);
      } catch (e) {
        importing = null;
        out.warn(`cannot import: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        rmSync(importFile, { force: true });
      }
    }
    if (cfg.saveLog) {
      try {
        this.log = await ConversationLog.open(logPath, { channelId: cfg.channelId, sessionGapMs: gapMs, now });
        out.info(`conversation log: ${logPath}${this.log.sessionId ? ` (going on with ${this.log.sessionId} from a little while ago)` : ''}`);
      } catch (e) {
        out.warn(`cannot open the conversation log (going on without it): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    try {
      this.store = await MemoryStore.open(memPath);
    } catch (e) {
      out.warn(`cannot open memory (going on without it): ${e instanceof Error ? e.message : String(e)}`);
    }
    if (importing) {
      try {
        if (importing.log && this.log) this.log.load(importing.log);
        else if (importing.log) out.warn('the export has a conversation log, but the log is off (memory.saveLog): it was not imported');
        if (importing.memory && this.store) this.store.load(importing.memory);
        out.info('imported');
      } catch (e) {
        out.warn(`the import failed partway (the point before-import has the state before it): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    /** An automatic point; a failure is only logged. */
    const autoPoint = (why: string) => {
      if (!this.log && !this.store) return;
      try {
        const p = backups.create({ log: this.log, store: this.store }, { auto: why });
        out.info(`made the backup point ${p.id}`);
      } catch (e) {
        out.warn(`could not make a backup point (${why}): ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    // once a day, at the first start
    if (cfg.keepBackups > 0 && !backups.madeToday('daily')) autoPoint('daily');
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
    /** Per place, the first line not answered yet. */
    const pendingUserId = new Map<string, number>();
    const MAIN = cfg.channelId;
    let tick = () => {};
    const speakerOf = speakers(lang).of;
    /** Topic candidates already offered (not offered again). */
    const usedTopics = new Set<string>();

    // promises (2026-11-26): in memory.db since 2026-11-28 (they go back with a backup, out with an export);
    // past ones are dropped after two days. Without the database (memory off) they last until a restart.
    const plansFile = join(ctx.dataDir, 'plans.json');
    let planList: Plan[] = [];
    if (this.store && existsSync(plansFile)) {
      try {
        if (!this.store.plans().length) for (const p of JSON.parse(readFileSync(plansFile, 'utf8')) as Plan[]) this.store.addPlan(p);
        renameSync(plansFile, `${plansFile}.old`);
        out.info('the promises in plans.json are in memory.db now (the file is plans.json.old)');
      } catch (e) {
        out.warn(`could not take over plans.json: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const allPlans = (): Plan[] => (this.store ? this.store.plans() : planList);
    const addPlan = (p: Plan) => {
      // the same promise said twice (a minute apart, the same what): kept once
      if (allPlans().some((q) => q.with === p.with && q.what === p.what && Math.abs(q.at - p.at) < 3_600_000)) return;
      try {
        if (this.store) {
          this.store.addPlan(p);
          this.store.dropPlansBefore(now() - 2 * 86_400_000);
        } else planList = [...planList, p].filter((q) => q.at > now() - 2 * 86_400_000).sort((a, b) => a.at - b.at);
      } catch (e) {
        out.warn(`cannot keep the promises: ${e instanceof Error ? e.message : String(e)}`);
      }
      out.info(`  a promise: "${p.what}" with ${p.with} at ${new Date(p.at).toLocaleString()}${p.dayOnly ? ' (the day only)' : ''}`);
    };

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
          const { durationMs, name, ...rest } = t;
          if (t.speakerId && name && t.speakerId !== cfg.ownerId) l.setPerson(t.speakerId, name);
          return l.addUser({ ...rest, speakerId: t.speakerId ?? cfg.ownerId, startedAt: endedAt - Math.round(durationMs), endedAt });
        });
        const place = t.place ?? MAIN;
        if (id !== undefined && !pendingUserId.has(place)) pendingUserId.set(place, id);
        tick();
      },
      said: (t) => {
        const id = save((l) => l.addAssistant(t));
        tick();
        return id;
      },
      takeUserId: (place = MAIN) => {
        const id = pendingUserId.get(place);
        pendingUserId.delete(place);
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
      diaryFor: (ask) => (self.store && words ? diaryBlock(words, self.store.diary(), now(), ask) : ''),
      closenessFor: (said, personId) => {
        if (!words) return undefined;
        const c = words.m.closeness;
        // a line marked with a name is that person's ([Claude]...); unmarked lines are the owner's
        const marked = speakerOf(said.split('\n').at(-1) ?? '');
        const name = personId && personId !== cfg.ownerId ? (service.names()[personId] ?? marked) : marked;
        if (!cfg.closeness || !self.log || !self.store) {
          const who = name ?? settings.userName;
          return who ? fill(c.partner, { name: who }) : c.partnerUnknown;
        }
        const id = personId ?? (name ? (Object.entries(settings.speakerNames).find(([, n]) => n === name)?.[0] ?? self.log.personId(name) ?? name) : cfg.ownerId);
        // first meeting, or how many days: by when they last spoke before this call (no memory at all: first meeting; 2026-11-19)
        const sid = service.currentSession() ?? self.log.sessionId;
        const start = sid ? (self.log.turnsAfter(sid, 0)[0]?.started_at ?? now()) : now();
        const last = self.log.lastSpokeBefore(id, start, id === cfg.ownerId);
        const row = self.store.relationship(id);
        return closenessBlock(words, row, name ?? settings.userName, { firstMeeting: last === null && !row, daysSinceLast: last === null ? undefined : (start - last) / 86_400_000, now: now() });
      },
      stageIndex: (personId = cfg.ownerId) => {
        const stages = words?.m.closeness.stages ?? [];
        if (!cfg.closeness || !self.store || !stages.length) return personId === cfg.ownerId ? 2 : 0;
        return stageIndexOf(stages, self.store.relationship(personId)?.score ?? 0);
      },
      names: () => ({ ...settings.speakerNames, ...(self.log?.people() ?? {}) }),
      namePlace: (place, name) => {
        if (self.log && self.log.personName(place) !== name) self.log.setPerson(place, name);
      },
      topics: () => {
        if (!self.store || !words) return '';
        const t = topicNotebook(words, self.store, { now: now(), exclude: usedTopics, random: this.random });
        for (const id of t.ids) usedTopics.add(id);
        if (t.ids.length) out.info(`  offering topic candidates (${t.ids.length})`);
        return t.text;
      },
      plans: (withId) => allPlans().filter((p) => p.at > now() - 2 * 3_600_000 && (withId === undefined || p.with === withId)),
      addPlan,
      dropPlan: (p) => {
        if (self.store) return self.store.dropPlan(p.with, p.what, p.at);
        const i = planList.findIndex((q) => q.with === p.with && q.what === p.what && q.at === p.at);
        if (i < 0) return false;
        planList = planList.filter((_, j) => j !== i);
        return true;
      },
    };
    ctx.services.provide('memory', service);

    // ---- in the background: extraction, then vectors and organizing ----
    // extracting and organizing memories, closeness; the diary may have its own ([llm] jobs: memory, diary)
    const llm = modelFor(ctx.services, 'memory');
    const diaryModel = modelFor(ctx.services, 'diary') ?? llm;
    const log = this.log;
    const store = this.store;
    let runAll = () => {};
    // shared with the memory command, so the same lines are never extracted twice at once
    const lock = { busy: false };
    if (log && store && llm && words && cfg.autoExtract) {
      const w = words;
      const signal = this.ac.signal;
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
          // the model may come only after memory was closed (stopping while it still loaded)
          if (!id || signal.aborted) return;
          // a new embedding model: memory as it was before its vectors are made
          const models = store.embeddingModels();
          if (cfg.keepBackups > 0 && models.length && !models.some((m) => m.id === id)) autoPoint('new-model');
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
        if (lock.busy || signal.aborted) return;
        // conversations gone quiet elsewhere (a DM, a channel) end, so they are remembered like an ended call
        if (all) for (const id of log.endIdle().filter((id) => id !== log.sessionId)) out.info(`a conversation elsewhere went quiet (${id}); remembering it`);
        lock.busy = true;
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
            // lines of people other than the owner go to the extraction model under their names
            names: service.names(),
            ownerId: cfg.ownerId,
          });
          for (const r of reports) out.info(describeExtract(r));
          // promises made: kept for sleep and replies (2026-11-26)
          for (const r of reports) for (const p of r.plans) addPlan(p);
          added = reports.some((r) => r.events.length > 0);
        } catch (e) {
          if (!signal.aborted) out.warn(`could not extract memories (trying again later): ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          lock.busy = false;
        }
        // vectors for new events, ended calls organized, the mid-term's overflow into long-term memory (no model call when nothing to do)
        if (all || added || overflow().length > 0) await fillVectors();
        // the diary: ended calls' days, made again from that day's raw conversation (no model call without new lines)
        if (all && !signal.aborted) {
          try {
            // not the conversations going on, in any place (2026-11-25: a channel's talk wrote the day again every minute)
            const going = [...log.openSessions(), service.currentSession()].filter((id): id is string => !!id);
            const r = await buildDiary(w, diaryModel ?? llm, log, store, { exclude: going, signal, now: now(), names: service.names() });
            for (const b of r.built) out.info(`wrote the diary (${b.day}, from ${b.chars} characters): ${b.text}`);
          } catch (e) {
            if (!signal.aborted) out.warn(`cannot write the diary (trying again later): ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        // closeness: ended calls, looked back on per person who spoke (2026-11-19)
        if (all && cfg.closeness && !signal.aborted) {
          try {
            const rs = await assessPendingCloseness(w, llm, log, store, {
              ownerId: cfg.ownerId,
              ownerName: settings.userName,
              names: service.names(),
              character: personaTraits(persona, settings),
              exclude: service.currentSession(),
              signal,
              now: now(),
            });
            for (const r of rs) {
              const who = r.personId === cfg.ownerId ? 'the owner' : (service.names()[r.personId] ?? r.personId);
              out.info(`closeness (${who}): ${r.change === 'closer' ? 'closer' : r.change === 'cooler' ? 'cooler' : 'the same'} ${Math.round(r.before)} -> ${Math.round(r.score)} (${r.stage}). ${r.reason}${r.linger ? ` Stays with her: "${r.linger}" (${r.lingerStrength})` : ' Nothing stays with her.'}`);
            }
          } catch (e) {
            if (!signal.aborted) out.warn(`cannot look back on closeness (trying again later): ${e instanceof Error ? e.message : String(e)}`);
          }
        }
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

    registerMemoryCommands(ctx, {
      log,
      store,
      words,
      llm,
      embed,
      modelId,
      names: settings.speakerNames,
      extractChars: cfg.extractChars,
      sessionGapMs: gapMs,
      character: cfg.feelings ? personaTraits(persona, settings) : undefined,
      lock,
      backups,
      current: () => ({ log: this.log, store: this.store }),
      exportDir: join(ctx.dataDir, 'exports'),
      now,
    });

    // a call ended (the owner left, goodbye): the next utterance starts a new conversation, and what is left goes into long-term memory now
    ctx.bus.on('brain.call-ended', ({ why }) => {
      if (!self.log?.sessionId) return;
      self.log.endSession();
      pendingUserId.delete(MAIN);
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
