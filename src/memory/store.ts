import { randomBytes } from 'node:crypto';
import { migrate, openDb, type Db, dumpDb, loadDump, type DbDump } from './sqlite.ts';

/**
 * Memory (memory.db): facts, events, how they are organized, the diary, and closeness.
 * A separate database from the conversation log (log.db), so turns are pointed at by number (no foreign keys).
 * The tables are the old bot's, so its memory.db opens as it is.
 */
const SCHEMA = [
  `-- Facts: "whose, about what" is the identity. Values are claims, with history
   CREATE TABLE facts (
     id          TEXT PRIMARY KEY,              -- fct_xxxx
     subject_id  TEXT NOT NULL,                 -- whom it is about ('user', or the character herself: 'character')
     key         TEXT NOT NULL,                 -- e.g. "favourite game"
     UNIQUE (subject_id, key)
   );
   CREATE TABLE fact_claims (
     id             TEXT PRIMARY KEY,           -- clm_xxxx
     fact_id        TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
     short          TEXT NOT NULL,              -- one line for the index (up to 30 characters)
     body           TEXT NOT NULL,
     basis          TEXT NOT NULL CHECK (basis IN ('explicit','repeated')),
     session_id     TEXT,
     source_turn_id INTEGER,                    -- turns.id in log.db
     stated_at      INTEGER NOT NULL,
     status         TEXT NOT NULL CHECK (status IN ('active','superseded')),
     superseded_by  TEXT REFERENCES fact_claims(id)
   );
   CREATE UNIQUE INDEX one_active_claim ON fact_claims(fact_id) WHERE status = 'active';

   -- Guesses (not in the index). Seen again in another conversation, they become facts
   CREATE TABLE fact_candidates (
     id             TEXT PRIMARY KEY,
     subject_id     TEXT NOT NULL,
     key            TEXT NOT NULL,
     short          TEXT NOT NULL,
     body           TEXT NOT NULL,
     session_id     TEXT NOT NULL,              -- the conversation it was last seen in
     source_turn_id INTEGER,
     seen_count     INTEGER NOT NULL DEFAULT 1,
     last_seen_at   INTEGER NOT NULL,
     UNIQUE (subject_id, key)
   );

   -- Events: appended, never rewritten
   CREATE TABLE events (
     id                 TEXT PRIMARY KEY,       -- evt_xxxx
     session_id         TEXT,
     origin             TEXT NOT NULL CHECK (origin IN ('observed','told')),
     occurred_at        INTEGER NOT NULL,
     occurred_precision TEXT NOT NULL CHECK (occurred_precision IN ('exact','day','week','month')),
     summary            TEXT NOT NULL,          -- what is searched. 1-2 sentences: with whom, doing what, how it went
     body               TEXT NOT NULL,
     participants       TEXT NOT NULL,          -- JSON array
     activity           TEXT NOT NULL,          -- the activity, normalized
     outcome            TEXT CHECK (outcome IN ('success','failure','neutral')),
     actor              TEXT NOT NULL CHECK (actor IN ('user','character')),
     source_turn_from   INTEGER,
     source_turn_to     INTEGER,
     created_at         INTEGER NOT NULL,
     topic              TEXT NOT NULL,          -- the heading (given alone when unsure)
     details            TEXT NOT NULL DEFAULT '[]',  -- names, numbers, dates, what was promised (JSON array)
     quotes             TEXT NOT NULL DEFAULT '[]',  -- memorable lines (JSON: {speaker, text, replyTo})
     open               INTEGER NOT NULL DEFAULT 0,  -- a story still going on
     open_note          TEXT
   );
   CREATE INDEX events_time ON events(occurred_at);
   CREATE INDEX events_open ON events(open, occurred_at);
   CREATE VIRTUAL TABLE events_fts USING fts5(summary, body, content='events', tokenize='trigram');
   CREATE TRIGGER events_ai AFTER INSERT ON events BEGIN
     INSERT INTO events_fts(rowid, summary, body) VALUES (new.rowid, new.summary, new.body);
   END;
   CREATE TRIGGER events_ad AFTER DELETE ON events BEGIN
     INSERT INTO events_fts(events_fts, rowid, summary, body) VALUES ('delete', old.rowid, old.summary, old.body);
   END;

   -- When events were used, and state for teasing (not used yet)
   CREATE TABLE event_usage (
     event_id   TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
     session_id TEXT NOT NULL,
     kind       TEXT NOT NULL CHECK (kind IN ('tease','hint','proactive','recall')),
     used_at    INTEGER NOT NULL,
     reaction   TEXT
   );
   CREATE TABLE event_flags (
     event_id        TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
     hold_session_id TEXT,
     no_tease_until  INTEGER
   );

   -- How far each conversation has been extracted
   CREATE TABLE progress (
     session_id    TEXT PRIMARY KEY,
     last_turn_id  INTEGER NOT NULL,
     updated_at    INTEGER NOT NULL
   );`,
  `-- Embeddings: one vector per event summary. A new model is built up (building), then swapped in
   CREATE TABLE embedding_models (
     id         TEXT PRIMARY KEY,               -- e.g. "bge-m3@q8" (other weights give slightly other vectors)
     dim        INTEGER NOT NULL,
     status     TEXT NOT NULL CHECK (status IN ('building','active','retired')),
     created_at INTEGER NOT NULL
   );
   CREATE UNIQUE INDEX one_active_model ON embedding_models(status) WHERE status = 'active';
   CREATE TABLE event_vectors (
     event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
     model_id TEXT NOT NULL REFERENCES embedding_models(id) ON DELETE CASCADE,
     vec      BLOB NOT NULL,                    -- Float32, length 1
     PRIMARY KEY (event_id, model_id)
   );`,
  `-- Organizing (organize.ts): stories of the same thing, their kinds, and one merged text per kind. Events are not rewritten
   CREATE TABLE memory_kinds (
     id         TEXT PRIMARY KEY,               -- knd_xxxx
     name       TEXT NOT NULL UNIQUE,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE stories (
     id         TEXT PRIMARY KEY,               -- sty_xxxx
     kind_id    TEXT NOT NULL REFERENCES memory_kinds(id) ON DELETE CASCADE,
     created_at INTEGER NOT NULL
   );
   CREATE TABLE story_events (
     event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
     story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE
   );
   CREATE INDEX story_events_story ON story_events(story_id);
   -- The merged text per kind. event_ids: what it was merged from (rebuilt when the kind's events differ)
   CREATE TABLE memories (
     kind_id   TEXT PRIMARY KEY REFERENCES memory_kinds(id) ON DELETE CASCADE,
     topic     TEXT NOT NULL,
     text      TEXT NOT NULL,
     event_ids TEXT NOT NULL,                   -- JSON array (oldest first)
     built_at  INTEGER NOT NULL
   );
   CREATE TABLE memory_vectors (
     kind_id  TEXT NOT NULL REFERENCES memories(kind_id) ON DELETE CASCADE,
     model_id TEXT NOT NULL REFERENCES embedding_models(id) ON DELETE CASCADE,
     vec      BLOB NOT NULL,
     PRIMARY KEY (kind_id, model_id)
   );`,
  `-- The diary (diary.ts). One line per day (days start at 4 am), rebuilt from that day's raw conversation
   CREATE TABLE diary (
     day      TEXT PRIMARY KEY,                 -- 'YYYY-MM-DD' (local time, 4 am to 4 am)
     text     TEXT NOT NULL,
     turns_to INTEGER NOT NULL,                 -- the newest turn it was built from (turns.id in the log)
     chars    INTEGER NOT NULL,                 -- characters of raw conversation it was built from
     built_at INTEGER NOT NULL
   );`,
  `-- Her feeling about an event (one sentence, her view). The facts go in summary and details
   ALTER TABLE events ADD COLUMN feeling TEXT;`,
  `-- Closeness. Grows with what happens in calls, not with time. After each call a model looks back and moves the score
   CREATE TABLE relationship (
     person_id  TEXT PRIMARY KEY,               -- the person's id
     score      REAL NOT NULL DEFAULT 0,        -- 0 to 100. The stage comes from it (relation.ts)
     note       TEXT NOT NULL DEFAULT '',       -- a short note on the relationship, in her words
     last_at    INTEGER,                        -- the last call looked back on (whether it has been a while)
     updated_at INTEGER NOT NULL
   );
   -- Each look back (which call, which way). Also keeps a call from being looked back on twice
   CREATE TABLE relationship_log (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     person_id  TEXT NOT NULL,
     session_id TEXT NOT NULL,
     change     TEXT NOT NULL,                  -- closer / same / cooler
     delta      REAL NOT NULL,
     score      REAL NOT NULL,                  -- the score after
     reason     TEXT NOT NULL,
     at         INTEGER NOT NULL,
     UNIQUE (person_id, session_id)
   );`,
  `-- Who asked to keep an event secret (2026-11-25; null: not a secret). Told to others she starts and stops herself
   ALTER TABLE events ADD COLUMN secret_of TEXT;`,
  `-- Who each person is, in her eyes (2026-11-25, the owner): short points, at most 150 characters, rewritten with closeness
   ALTER TABLE relationship ADD COLUMN profile TEXT NOT NULL DEFAULT '';`,
  `-- A feeling that stays after a call, in her words, and how strong it was then (2026-11-28, the owner); it fades from last_at
   ALTER TABLE relationship ADD COLUMN linger TEXT NOT NULL DEFAULT '';
   ALTER TABLE relationship ADD COLUMN linger_strength REAL NOT NULL DEFAULT 0;`,
  `-- Promises (2026-11-26; in the database from 2026-11-28, they were plans.json): with whom, what, when
   CREATE TABLE plans (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     with_id   TEXT NOT NULL,                   -- the person's id
     what      TEXT NOT NULL,
     at        INTEGER NOT NULL,                -- when (ms)
     day_only  INTEGER NOT NULL,                -- 1: only the day was said (at is noon)
     made_at   INTEGER NOT NULL
   );
   -- What she did alone (2026-11-28; they were alone.json), in her words
   CREATE TABLE alone (
     id        INTEGER PRIMARY KEY AUTOINCREMENT,
     text      TEXT NOT NULL,
     at        INTEGER NOT NULL
   );`,
];

export type AloneRow = { text: string; at: number };

export type DiaryRow = { day: string; text: string; turnsTo: number; chars: number; builtAt: number };

export type RelationRow = { personId: string; score: number; note: string; profile: string; linger: string; lingerStrength: number; lastAt: number | null; updatedAt: number };

export type MemoryRow = { kindId: string; kind: string; topic: string; text: string; eventIds: string[]; builtAt: number };

export type Quote = { speaker: 'user' | 'character'; text: string; replyTo?: string };
export type Origin = 'observed' | 'told';
export type Precision = 'exact' | 'day' | 'week' | 'month';
export type Outcome = 'success' | 'failure' | 'neutral';

export type EventRow = {
  id: string;
  session_id: string | null;
  origin: Origin;
  occurred_at: number;
  occurred_precision: Precision;
  summary: string;
  body: string;
  participants: string[];
  activity: string;
  outcome: Outcome | null;
  actor: 'user' | 'character';
  source_turn_from: number | null;
  source_turn_to: number | null;
  created_at: number;
  topic: string;
  details: string[];
  quotes: Quote[];
  open: boolean;
  open_note: string | null;
  /** Her feeling (one sentence, her view). Only when extraction was asked for it. */
  feeling?: string | null;
  /** Who asked to keep it secret (absent or null: not a secret). */
  secret_of?: string | null;
};

export type NewEvent = Omit<EventRow, 'id' | 'created_at'>;

/** A fact in force (one that goes in the index). */
export type FactView = {
  fact_id: string;
  claim_id: string;
  subject_id: string;
  key: string;
  short: string;
  body: string;
  basis: 'explicit' | 'repeated';
  stated_at: number;
  session_id: string | null;
  /** The claim before (for 30 days after a change, "it used to be ..." goes with it). */
  previous: { short: string; stated_at: number } | null;
};

export type CandidateRow = { id: string; key: string; short: string; body: string; seen_count: number; session_id: string; last_seen_at: number };

export type FactInput = { key: string; short: string; body: string; sessionId: string; sourceTurnId?: number; statedAt: number; subject?: string };

export type StoreOptions = {
  /** For measuring only: ids count up from 0, so the same steps give the same ids and the same requests (answers can be reused). */
  countingIds?: boolean;
};

export class MemoryStore {
  private idCount = 0;

  private constructor(
    private readonly db: Db,
    private readonly opts: StoreOptions = {},
  ) {
    migrate(db, SCHEMA);
  }

  private rid(prefix: string): string {
    return this.opts.countingIds ? `${prefix}_${(this.idCount++).toString(16).padStart(8, '0')}` : `${prefix}_${randomBytes(4).toString('hex')}`;
  }

  static async open(path: string, opts: StoreOptions = {}): Promise<MemoryStore> {
    return new MemoryStore(await openDb(path), opts);
  }

  addEvent(e: NewEvent, now = Date.now()): string {
    const id = this.rid('evt');
    this.db
      .prepare(
        `INSERT INTO events (id, session_id, origin, occurred_at, occurred_precision, summary, body, participants, activity, outcome, actor,
           source_turn_from, source_turn_to, created_at, topic, details, quotes, open, open_note, feeling, secret_of)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        e.session_id,
        e.origin,
        e.occurred_at,
        e.occurred_precision,
        e.summary,
        e.body,
        JSON.stringify(e.participants),
        e.activity,
        e.outcome,
        e.actor,
        e.source_turn_from,
        e.source_turn_to,
        now,
        e.topic,
        JSON.stringify(e.details),
        JSON.stringify(e.quotes),
        e.open ? 1 : 0,
        e.open_note,
        e.feeling ?? null,
        e.secret_of ?? null,
      );
    return id;
  }

  /** Marks a story as over. The text is not rewritten (events are only appended). */
  closeOpen(id: string): void {
    this.db.prepare('UPDATE events SET open = 0 WHERE id = ?').run(id);
  }

  events(opts: { openOnly?: boolean; limit?: number } = {}): EventRow[] {
    const rows = this.db
      .prepare(`SELECT * FROM events ${opts.openOnly ? 'WHERE open = 1' : ''} ORDER BY occurred_at DESC, created_at DESC LIMIT ?`)
      .all(opts.limit ?? 1000) as Record<string, unknown>[];
    return rows.map(toEvent);
  }

  /**
   * Adds or changes a fact the person stated plainly.
   * The new claim goes in as active, the old one becomes superseded and points at it (call inside one transaction).
   */
  stateFact(f: FactInput, basis: 'explicit' | 'repeated' = 'explicit'): 'added' | 'updated' | 'same' {
    const subject = f.subject ?? 'user';
    let fact = this.db.prepare('SELECT id FROM facts WHERE subject_id = ? AND key = ?').get(subject, f.key) as { id: string } | undefined;
    if (!fact) {
      fact = { id: this.rid('fct') };
      this.db.prepare('INSERT INTO facts (id, subject_id, key) VALUES (?, ?, ?)').run(fact.id, subject, f.key);
    }
    const cur = this.db.prepare("SELECT id, short FROM fact_claims WHERE fact_id = ? AND status = 'active'").get(fact.id) as { id: string; short: string } | undefined;
    if (cur && cur.short === f.short) return 'same';
    const claimId = this.rid('clm');
    // Only one claim may be active (one_active_claim): retire the old one first, insert the new one, then point at it
    if (cur) this.db.prepare("UPDATE fact_claims SET status = 'superseded' WHERE id = ?").run(cur.id);
    this.db
      .prepare(
        `INSERT INTO fact_claims (id, fact_id, short, body, basis, session_id, source_turn_id, stated_at, status, superseded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL)`,
      )
      .run(claimId, fact.id, f.short, f.body, basis, f.sessionId, f.sourceTurnId ?? null, f.statedAt);
    if (cur) this.db.prepare('UPDATE fact_claims SET superseded_by = ? WHERE id = ?').run(claimId, cur.id);
    // A guess about the same thing is no longer needed
    this.db.prepare('DELETE FROM fact_candidates WHERE subject_id = ? AND key = ?').run(subject, f.key);
    return cur ? 'updated' : 'added';
  }

  /**
   * The model's guess (the person did not say it plainly). Kept as a candidate; seen again in another conversation,
   * it becomes a fact with basis 'repeated'. Nothing happens when the same fact is already known.
   */
  observeCandidate(f: FactInput): 'candidate' | 'promoted' | 'ignored' {
    const subject = f.subject ?? 'user';
    const known = this.db
      .prepare("SELECT c.short FROM facts fa JOIN fact_claims c ON c.fact_id = fa.id AND c.status = 'active' WHERE fa.subject_id = ? AND fa.key = ?")
      .get(subject, f.key) as { short: string } | undefined;
    // Same as the known fact: nothing. Different: it may have changed, so it becomes a candidate (not rewritten at once)
    if (known && known.short === f.short) return 'ignored';
    const cand = this.db.prepare('SELECT * FROM fact_candidates WHERE subject_id = ? AND key = ?').get(subject, f.key) as CandidateRow | undefined;
    // About herself, only when said again in another conversation on another day (a passing idea does not become her setting)
    const otherDay = (a: number, b: number) => new Date(a).toDateString() !== new Date(b).toDateString();
    const confirmed = cand && cand.session_id !== f.sessionId && (subject !== 'character' || otherDay(cand.last_seen_at, f.statedAt));
    if (cand && confirmed) {
      this.stateFact(f, 'repeated');
      return 'promoted';
    }
    if (cand) {
      this.db
        .prepare('UPDATE fact_candidates SET short = ?, body = ?, seen_count = seen_count + 1, last_seen_at = ?, source_turn_id = ? WHERE id = ?')
        .run(f.short, f.body, f.statedAt, f.sourceTurnId ?? null, cand.id);
    } else {
      this.db
        .prepare(
          `INSERT INTO fact_candidates (id, subject_id, key, short, body, session_id, source_turn_id, seen_count, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        )
        .run(this.rid('cnd'), subject, f.key, f.short, f.body, f.sessionId, f.sourceTurnId ?? null, f.statedAt);
    }
    return 'candidate';
  }

  /** The facts in force (the ones in the index). */
  facts(subject = 'user'): FactView[] {
    const rows = this.db
      .prepare(
        `SELECT fa.id AS fact_id, c.id AS claim_id, fa.subject_id, fa.key, c.short, c.body, c.basis, c.stated_at, c.session_id,
                p.short AS prev_short, p.stated_at AS prev_at
         FROM facts fa
         JOIN fact_claims c ON c.fact_id = fa.id AND c.status = 'active'
         LEFT JOIN fact_claims p ON p.superseded_by = c.id
         WHERE fa.subject_id = ?
         ORDER BY c.stated_at`,
      )
      .all(subject) as Record<string, unknown>[];
    return rows.map((r) => ({
      fact_id: String(r.fact_id),
      claim_id: String(r.claim_id),
      subject_id: String(r.subject_id),
      key: String(r.key),
      short: String(r.short),
      body: String(r.body),
      basis: r.basis as 'explicit' | 'repeated',
      stated_at: Number(r.stated_at),
      session_id: (r.session_id as string | null) ?? null,
      previous: r.prev_short ? { short: String(r.prev_short), stated_at: Number(r.prev_at) } : null,
    }));
  }

  candidates(subject = 'user'): CandidateRow[] {
    return this.db.prepare('SELECT * FROM fact_candidates WHERE subject_id = ? ORDER BY last_seen_at').all(subject) as CandidateRow[];
  }

  /** How far that conversation has been extracted (0 if not yet). */
  progress(sessionId: string): number {
    const r = this.db.prepare('SELECT last_turn_id FROM progress WHERE session_id = ?').get(sessionId) as { last_turn_id: number } | undefined;
    return r?.last_turn_id ?? 0;
  }

  setProgress(sessionId: string, lastTurnId: number, now = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO progress (session_id, last_turn_id, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_turn_id = excluded.last_turn_id, updated_at = excluded.updated_at`,
      )
      .run(sessionId, lastTurnId, now);
  }

  /** The embedding models. */
  embeddingModels(): { id: string; dim: number; status: 'building' | 'active' | 'retired' }[] {
    return this.db.prepare('SELECT id, dim, status FROM embedding_models ORDER BY created_at').all() as { id: string; dim: number; status: 'building' | 'active' | 'retired' }[];
  }

  /** Registers the embedding model in use: active if none is, otherwise building (being rebuilt). */
  registerModel(id: string, dim: number, now = Date.now()): 'active' | 'building' | 'retired' {
    const cur = this.db.prepare('SELECT dim, status FROM embedding_models WHERE id = ?').get(id) as { dim: number; status: string } | undefined;
    if (cur) {
      if (cur.dim !== dim) throw new Error(`embedding model ${id} changed from ${cur.dim} to ${dim} dimensions`);
      return cur.status as 'active' | 'building' | 'retired';
    }
    const hasActive = this.db.prepare("SELECT 1 FROM embedding_models WHERE status = 'active'").get();
    const status = hasActive ? 'building' : 'active';
    this.db.prepare('INSERT INTO embedding_models (id, dim, status, created_at) VALUES (?, ?, ?, ?)').run(id, dim, status, now);
    return status;
  }

  /** Events without a vector for that model (oldest first). */
  eventsWithoutVector(modelId: string, limit = 64): { id: string; summary: string }[] {
    return this.db
      .prepare(
        `SELECT e.id, e.summary FROM events e
         WHERE NOT EXISTS (SELECT 1 FROM event_vectors v WHERE v.event_id = e.id AND v.model_id = ?)
         ORDER BY e.created_at, e.id LIMIT ?`,
      )
      .all(modelId, limit) as { id: string; summary: string }[];
  }

  /**
   * Saves vectors. Those of events deleted while they were being computed are dropped (deleted memories stay out of the index).
   * @returns how many were saved
   */
  putVectors(modelId: string, rows: { eventId: string; vec: Float32Array }[]): number {
    const st = this.db.prepare('INSERT OR REPLACE INTO event_vectors (event_id, model_id, vec) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)');
    let n = 0;
    this.transaction(() => {
      for (const r of rows) {
        const vec = new Uint8Array(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength);
        n += Number(st.run(r.eventId, modelId, vec, r.eventId).changes);
      }
    });
    return n;
  }

  /**
   * Once a model being built covers every event, swaps it in and deletes the old model with its vectors.
   * @returns whether it was swapped in
   */
  activateIfComplete(modelId: string): boolean {
    const m = this.db.prepare('SELECT status FROM embedding_models WHERE id = ?').get(modelId) as { status: string } | undefined;
    if (!m || m.status !== 'building') return false;
    if (this.eventsWithoutVector(modelId, 1).length) return false;
    this.transaction(() => {
      // Vectors of deleted events go with them (cascade); count them anyway
      const stray = this.db
        .prepare('SELECT COUNT(*) AS n FROM event_vectors v WHERE v.model_id = ? AND NOT EXISTS (SELECT 1 FROM events e WHERE e.id = v.event_id)')
        .get(modelId) as { n: number };
      if (stray.n) throw new Error(`the rebuilt index has ${stray.n} vectors of deleted events`);
      this.db.prepare("UPDATE embedding_models SET status = 'retired' WHERE status = 'active'").run();
      this.db.prepare("UPDATE embedding_models SET status = 'active' WHERE id = ?").run(modelId);
      this.db.prepare("DELETE FROM embedding_models WHERE status = 'retired'").run(); // vectors cascade
    });
    return true;
  }

  /** Every vector of a model (event id -> vector). Without a model: the one in use. */
  vectors(modelId?: string): Map<string, Float32Array> {
    const id = modelId ?? this.activeModel();
    const out = new Map<string, Float32Array>();
    if (!id) return out;
    const rows = this.db.prepare('SELECT event_id, vec FROM event_vectors WHERE model_id = ?').all(id) as { event_id: string; vec: Uint8Array }[];
    for (const r of rows) out.set(r.event_id, new Float32Array(r.vec.slice().buffer));
    return out;
  }

  /** Only these events' vectors (used before every reply, so not all of them). Without a model: the one in use. */
  vectorsOf(eventIds: string[], modelId?: string): Map<string, Float32Array> {
    const out = new Map<string, Float32Array>();
    const id = modelId ?? this.activeModel();
    if (!id || !eventIds.length) return out;
    const q = this.db.prepare('SELECT vec FROM event_vectors WHERE model_id = ? AND event_id = ?');
    for (const e of eventIds) {
      const r = q.get(id, e) as { vec: Uint8Array } | undefined;
      if (r) out.set(e, new Float32Array(r.vec.slice().buffer));
    }
    return out;
  }

  // ---------------------------------------------------------------- organizing (organize.ts)

  /** Events in no story yet (in the order extracted). */
  unorganizedEvents(): EventRow[] {
    const rows = this.db
      .prepare('SELECT e.* FROM events e WHERE NOT EXISTS (SELECT 1 FROM story_events s WHERE s.event_id = e.id) ORDER BY e.created_at, e.rowid')
      .all() as Record<string, unknown>[];
    return rows.map(toEvent);
  }

  eventsByIds(ids: string[]): EventRow[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`SELECT * FROM events WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) as Record<string, unknown>[];
    const by = new Map(rows.map((r) => [String(r.id), toEvent(r)]));
    return ids.flatMap((id) => by.get(id) ?? []);
  }

  /** The stories and their events (oldest first). */
  stories(): { id: string; kindId: string; eventIds: string[] }[] {
    const rows = this.db
      .prepare(
        `SELECT s.id, s.kind_id, e.id AS event_id FROM stories s
         JOIN story_events se ON se.story_id = s.id JOIN events e ON e.id = se.event_id
         ORDER BY s.created_at, s.id, e.occurred_at, e.created_at`,
      )
      .all() as { id: string; kind_id: string; event_id: string }[];
    const by = new Map<string, { id: string; kindId: string; eventIds: string[] }>();
    for (const r of rows) {
      const s = by.get(r.id) ?? { id: r.id, kindId: r.kind_id, eventIds: [] };
      s.eventIds.push(r.event_id);
      by.set(r.id, s);
    }
    return [...by.values()];
  }

  /** The relationship with that person (undefined until looked back on). */
  relationship(personId: string): RelationRow | undefined {
    const r = this.db.prepare('SELECT * FROM relationship WHERE person_id = ?').get(personId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      personId,
      score: Number(r.score),
      note: String(r.note),
      profile: String(r.profile ?? ''),
      linger: String(r.linger ?? ''),
      lingerStrength: Number(r.linger_strength ?? 0),
      lastAt: r.last_at === null ? null : Number(r.last_at),
      updatedAt: Number(r.updated_at),
    };
  }

  /** Keeps a look back (rewrites the score and note, adds to the log). Nothing if that call was already looked back on (false). */
  putRelationship(
    personId: string,
    e: { sessionId: string; change: string; delta: number; score: number; reason: string; note: string; profile?: string; linger?: string; lingerStrength?: number; lastAt: number },
    now = Date.now(),
  ): boolean {
    if (this.relationAssessed(personId, e.sessionId)) return false;
    return this.transaction(() => {
      this.db
        .prepare('INSERT INTO relationship_log (person_id, session_id, change, delta, score, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(personId, e.sessionId, e.change, e.delta, e.score, e.reason, now);
      this.db
        .prepare(
          `INSERT INTO relationship (person_id, score, note, profile, linger, linger_strength, last_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(person_id) DO UPDATE SET score = excluded.score, note = excluded.note, profile = excluded.profile,
             linger = excluded.linger, linger_strength = excluded.linger_strength, last_at = excluded.last_at, updated_at = excluded.updated_at`,
        )
        .run(personId, e.score, e.note, e.profile ?? '', e.linger ?? '', e.lingerStrength ?? 0, e.lastAt, now);
      return true;
    });
  }

  /** Promises, soonest first. */
  plans(): { what: string; with: string; at: number; dayOnly: boolean; madeAt: number }[] {
    const rows = this.db.prepare('SELECT with_id, what, at, day_only, made_at FROM plans ORDER BY at, id').all() as Record<string, unknown>[];
    return rows.map((r) => ({ what: String(r.what), with: String(r.with_id), at: Number(r.at), dayOnly: Number(r.day_only) === 1, madeAt: Number(r.made_at) }));
  }

  addPlan(p: { what: string; with: string; at: number; dayOnly: boolean; madeAt: number }): void {
    this.db.prepare('INSERT INTO plans (with_id, what, at, day_only, made_at) VALUES (?, ?, ?, ?, ?)').run(p.with, p.what, p.at, p.dayOnly ? 1 : 0, p.madeAt);
  }

  /** Drops one promise (with whom, what, when); false when there was none. */
  dropPlan(withId: string, what: string, at: number): boolean {
    const row = this.db.prepare('SELECT id FROM plans WHERE with_id = ? AND what = ? AND at = ? ORDER BY id LIMIT 1').get(withId, what, at) as { id: number } | undefined;
    if (!row) return false;
    this.db.prepare('DELETE FROM plans WHERE id = ?').run(row.id);
    return true;
  }

  /** Drops promises whose time was before this. */
  dropPlansBefore(at: number): void {
    this.db.prepare('DELETE FROM plans WHERE at < ?').run(at);
  }

  /** What she did alone, oldest first. */
  alone(): AloneRow[] {
    return (this.db.prepare('SELECT text, at FROM alone ORDER BY at, id').all() as Record<string, unknown>[]).map((r) => ({ text: String(r.text), at: Number(r.at) }));
  }

  addAlone(e: AloneRow): void {
    this.db.prepare('INSERT INTO alone (text, at) VALUES (?, ?)').run(e.text, e.at);
  }

  /** Drops what she did alone before this. */
  dropAloneBefore(at: number): void {
    this.db.prepare('DELETE FROM alone WHERE at < ?').run(at);
  }

  /** Whether that call was already looked back on. */
  relationAssessed(personId: string, sessionId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM relationship_log WHERE person_id = ? AND session_id = ?').get(personId, sessionId);
  }

  /** The diary (oldest first). */
  diary(): DiaryRow[] {
    return (this.db.prepare('SELECT * FROM diary ORDER BY day').all() as Record<string, unknown>[]).map((r) => ({
      day: String(r.day),
      text: String(r.text),
      turnsTo: Number(r.turns_to),
      chars: Number(r.chars),
      builtAt: Number(r.built_at),
    }));
  }

  /** Writes that day's diary (rewrites it if there is one). */
  putDiary(day: string, text: string, turnsTo: number, chars: number, now = Date.now()): void {
    this.db
      .prepare(
        'INSERT INTO diary (day, text, turns_to, chars, built_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET text = excluded.text, turns_to = excluded.turns_to, chars = excluded.chars, built_at = excluded.built_at',
      )
      .run(day, text, turnsTo, chars, now);
  }

  /** Kind id -> name. */
  kindNames(): Map<string, string> {
    return new Map((this.db.prepare('SELECT id, name FROM memory_kinds').all() as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  }

  /** Kind names (in the order made). */
  kinds(): string[] {
    return (this.db.prepare('SELECT name FROM memory_kinds ORDER BY created_at, rowid').all() as { name: string }[]).map((r) => r.name);
  }

  /** Puts an event in a story. Not if the event or the story was deleted meanwhile. */
  joinStory(eventId: string, storyId: string): boolean {
    const r = this.db
      .prepare(
        `INSERT OR IGNORE INTO story_events (event_id, story_id)
         SELECT ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?) AND EXISTS (SELECT 1 FROM stories WHERE id = ?)`,
      )
      .run(eventId, storyId, eventId, storyId);
    return Number(r.changes) > 0;
  }

  /** Starts a new story with one event, making the kind if it does not exist yet. */
  newStory(eventId: string, kind: string, now = Date.now()): { story: boolean; newKind: boolean } {
    return this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM events WHERE id = ?').get(eventId)) return { story: false, newKind: false };
      if (this.db.prepare('SELECT 1 FROM story_events WHERE event_id = ?').get(eventId)) return { story: false, newKind: false };
      let k = this.db.prepare('SELECT id FROM memory_kinds WHERE name = ?').get(kind) as { id: string } | undefined;
      const newKind = !k;
      if (!k) {
        k = { id: this.rid('knd') };
        this.db.prepare('INSERT INTO memory_kinds (id, name, created_at) VALUES (?, ?, ?)').run(k.id, kind, now);
      }
      const sid = this.rid('sty');
      this.db.prepare('INSERT INTO stories (id, kind_id, created_at) VALUES (?, ?, ?)').run(sid, k.id, now);
      this.db.prepare('INSERT INTO story_events (event_id, story_id) VALUES (?, ?)').run(eventId, sid);
      return { story: true, newKind };
    });
  }

  /**
   * Deletes stories and kinds left empty by deleted events (the names of deleted memories do not stay either).
   * @returns how many kinds were deleted
   */
  removeEmptyStories(): number {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM stories WHERE NOT EXISTS (SELECT 1 FROM story_events se WHERE se.story_id = stories.id)').run();
      return Number(this.db.prepare('DELETE FROM memory_kinds WHERE NOT EXISTS (SELECT 1 FROM stories s WHERE s.kind_id = memory_kinds.id)').run().changes);
    });
  }

  /** Each kind's events now (oldest first). */
  private kindMembers(): Map<string, { name: string; eventIds: string[] }> {
    const rows = this.db
      .prepare(
        `SELECT k.id, k.name, e.id AS event_id FROM memory_kinds k
         JOIN stories s ON s.kind_id = k.id JOIN story_events se ON se.story_id = s.id JOIN events e ON e.id = se.event_id
         ORDER BY k.created_at, k.rowid, e.occurred_at, e.created_at, e.rowid`,
      )
      .all() as { id: string; name: string; event_id: string }[];
    const by = new Map<string, { name: string; eventIds: string[] }>();
    for (const r of rows) {
      const k = by.get(r.id) ?? { name: r.name, eventIds: [] };
      k.eventIds.push(r.event_id);
      by.set(r.id, k);
    }
    return by;
  }

  /**
   * Kinds to rebuild: no merged text yet or its events changed (build), or the text is fine but has no vector for the model (vector).
   * Texts of kinds whose events are gone are deleted here.
   * include: compare only the events allowed into the merged text (e.g. only those out of the conversation window).
   */
  staleMemories(modelId: string, include?: (eventId: string) => boolean): { kindId: string; name: string; eventIds: string[]; need: 'build' | 'vector' }[] {
    const cur = this.kindMembers();
    if (include)
      for (const [id, k] of cur) {
        const ids = k.eventIds.filter(include);
        if (ids.length) cur.set(id, { ...k, eventIds: ids });
        else cur.delete(id);
      }
    const saved = this.db
      .prepare('SELECT m.kind_id, m.event_ids, v.kind_id AS has_vec FROM memories m LEFT JOIN memory_vectors v ON v.kind_id = m.kind_id AND v.model_id = ?')
      .all(modelId) as { kind_id: string; event_ids: string; has_vec: string | null }[];
    const savedBy = new Map(saved.map((s) => [s.kind_id, s]));
    for (const s of saved) if (!cur.has(s.kind_id)) this.db.prepare('DELETE FROM memories WHERE kind_id = ?').run(s.kind_id);
    const out: { kindId: string; name: string; eventIds: string[]; need: 'build' | 'vector' }[] = [];
    for (const [kindId, k] of cur) {
      const s = savedBy.get(kindId);
      if (!s || JSON.stringify(k.eventIds) !== s.event_ids) out.push({ kindId, ...k, need: 'build' });
      else if (!s.has_vec) out.push({ kindId, ...k, need: 'vector' });
    }
    return out;
  }

  /**
   * Saves a merged text with its vector. Not if its events changed meanwhile (rebuilt next time).
   * @returns whether it was saved
   */
  putMemory(kindId: string, m: { topic: string; text: string; eventIds: string[] }, modelId: string, vec: Float32Array, now = Date.now()): boolean {
    return this.transaction(() => {
      // Are its events still in that kind (in the same order)? The merged text may use only some of them (include)
      const cur = this.kindMembers().get(kindId);
      if (!cur) return false;
      const kept = cur.eventIds.filter((id) => m.eventIds.includes(id));
      if (JSON.stringify(kept) !== JSON.stringify(m.eventIds)) return false;
      this.db
        .prepare(
          `INSERT INTO memories (kind_id, topic, text, event_ids, built_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(kind_id) DO UPDATE SET topic = excluded.topic, text = excluded.text, event_ids = excluded.event_ids, built_at = excluded.built_at`,
        )
        .run(kindId, m.topic, m.text, JSON.stringify(m.eventIds), now);
      // The text changed, so other models' vectors are old too
      this.db.prepare('DELETE FROM memory_vectors WHERE kind_id = ?').run(kindId);
      this.db.prepare('INSERT INTO memory_vectors (kind_id, model_id, vec) VALUES (?, ?, ?)').run(kindId, modelId, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
      return true;
    });
  }

  /** Adds another model's vector to an unchanged text. */
  putMemoryVector(kindId: string, modelId: string, vec: Float32Array): void {
    this.db
      .prepare('INSERT OR REPLACE INTO memory_vectors (kind_id, model_id, vec) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM memories WHERE kind_id = ?)')
      .run(kindId, modelId, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength), kindId);
  }

  /** The merged texts (in the order the kinds were made). */
  memories(): MemoryRow[] {
    const rows = this.db
      .prepare('SELECT m.*, k.name FROM memories m JOIN memory_kinds k ON k.id = m.kind_id ORDER BY k.created_at, k.rowid')
      .all() as { kind_id: string; name: string; topic: string; text: string; event_ids: string; built_at: number }[];
    return rows.map((r) => ({ kindId: r.kind_id, kind: r.name, topic: r.topic, text: r.text, eventIds: JSON.parse(r.event_ids) as string[], builtAt: r.built_at }));
  }

  /** The merged texts' vectors (kind id -> vector). Without a model: the one in use. */
  memoryVectors(modelId?: string): Map<string, Float32Array> {
    const id = modelId ?? this.activeModel();
    const out = new Map<string, Float32Array>();
    if (!id) return out;
    const rows = this.db.prepare('SELECT kind_id, vec FROM memory_vectors WHERE model_id = ?').all(id) as { kind_id: string; vec: Uint8Array }[];
    for (const r of rows) out.set(r.kind_id, new Float32Array(r.vec.slice().buffer));
    return out;
  }

  /** How many events there are. */
  eventCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  }

  /** Writes everything at once (nothing half-written if it fails midway). */
  transaction<T>(f: () => T): T {
    this.db.exec('BEGIN');
    try {
      const r = f();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** The schema version this code makes (an export loads only into the same). */
  static readonly schemaVersion = SCHEMA.length;

  /** Every row, for an export. */
  dump(): DbDump {
    return dumpDb(this.db);
  }

  /** Loads an export into this database, which must be new and empty. */
  load(d: DbDump): void {
    loadDump(this.db, d);
  }

  /** A consistent copy of the whole database into a new file (works while it is in use). */
  backupTo(path: string): void {
    this.db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  }

  close(): void {
    this.db.close();
  }

  private activeModel(): string | undefined {
    return (this.db.prepare("SELECT id FROM embedding_models WHERE status = 'active'").get() as { id: string } | undefined)?.id;
  }
}

function toEvent(r: Record<string, unknown>): EventRow {
  return {
    ...(r as unknown as EventRow),
    participants: JSON.parse(String(r.participants)) as string[],
    details: JSON.parse(String(r.details)) as string[],
    quotes: JSON.parse(String(r.quotes)) as Quote[],
    open: r.open === 1,
  };
}
