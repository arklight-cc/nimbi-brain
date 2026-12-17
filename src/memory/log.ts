import { randomBytes } from 'node:crypto';
import { migrate, openDb, type Db, dumpDb, loadDump, type DbDump } from './sqlite.ts';

/**
 * The raw conversation log. A separate database from memory (memory.db), kept without a time limit.
 * Never given to the character directly: it is the material for memory, and for checking.
 * Text only; audio is not kept. The tables are the old bot's, so its log.db opens as it is.
 */
const SCHEMA = [
  `CREATE TABLE sessions (
     id          TEXT PRIMARY KEY,
     channel_id  TEXT NOT NULL,
     started_at  INTEGER NOT NULL,
     last_at     INTEGER NOT NULL,       -- when someone last spoke (whether the conversation goes on)
     ended_at    INTEGER
   );
   CREATE TABLE turns (
     id              INTEGER PRIMARY KEY,
     session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
     role            TEXT NOT NULL CHECK (role IN ('user','assistant','event')),
     speaker_id      TEXT,                -- the speaker's user id
     text            TEXT NOT NULL,
     started_at      INTEGER NOT NULL,
     ended_at        INTEGER,
     interrupted     INTEGER NOT NULL DEFAULT 0,   -- assistant: cut off before the end
     kind            TEXT,                -- user: turn / backchannel / stop_command
     source          TEXT,                -- voice / text
     header          TEXT,                -- the assistant's header (JSON)
     memory_excluded INTEGER NOT NULL DEFAULT 0    -- 1: not material for memory
   );
   CREATE INDEX turns_session ON turns(session_id, id);
   CREATE INDEX turns_time ON turns(started_at);
   CREATE INDEX sessions_time ON sessions(started_at);`,
  `-- How the voice sounded: the emotion and sound event speech recognition gave (e.g. {"emotion":"HAPPY","event":"Laughter"})
   ALTER TABLE turns ADD COLUMN voice TEXT;`,
  `-- The people she talks with (2026-11-25: anyone in the server): an id stable across names, the name shown last
   CREATE TABLE people (
     id          TEXT PRIMARY KEY,
     name        TEXT NOT NULL,
     updated_at  INTEGER NOT NULL
   );`,
];

export type UserTurn = {
  text: string;
  speakerId?: string;
  /** Where (a DM with someone, a channel; absent: the main place, the owner's call and DMs). */
  place?: string;
  kind?: 'turn' | 'backchannel' | 'stop_command';
  source: 'voice' | 'text';
  startedAt?: number;
  endedAt?: number;
  /** How the voice sounded (from speech recognition). */
  voice?: { emotion?: string; event?: string };
};

export type AssistantTurn = {
  text: string;
  interrupted: boolean;
  /** Where (absent: the main place). */
  place?: string;
  header?: Record<string, unknown>;
  startedAt?: number;
  endedAt?: number;
};

export type SessionRow = { id: string; channel_id: string; started_at: number; last_at: number; ended_at: number | null; turns: number };
export type TurnRow = {
  id: number;
  session_id: string;
  role: 'user' | 'assistant' | 'event';
  speaker_id: string | null;
  text: string;
  started_at: number;
  ended_at: number | null;
  interrupted: number;
  kind: string | null;
  source: string | null;
  header: string | null;
  memory_excluded: number;
  /** How the voice sounded (JSON). */
  voice?: string | null;
};

export type LogOptions = {
  /** The main place (the owner's call and DMs). Other places (a DM with someone, a channel) have their own conversations. */
  channelId: string;
  /** After this long with nobody speaking, the next utterance starts a new conversation (session). */
  sessionGapMs: number;
  now?: () => number;
};

export class ConversationLog {
  /** The conversation going on in each place. */
  private readonly open = new Map<string, { id: string; lastAt: number }>();
  private readonly now: () => number;

  private constructor(
    private readonly db: Db,
    private readonly o: LogOptions,
  ) {
    this.now = o.now ?? Date.now;
    migrate(db, SCHEMA);
    // A conversation from a little while ago goes on (a restart alone does not start a new one), in every place
    const rows = db.prepare('SELECT id, channel_id, last_at FROM sessions WHERE ended_at IS NULL ORDER BY last_at').all() as { id: string; channel_id: string; last_at: number }[];
    for (const r of rows) {
      const was = this.open.get(r.channel_id);
      if (was) {
        this.open.delete(r.channel_id);
        this.closeSession(was.id, was.lastAt);
      }
      if (this.now() - r.last_at < o.sessionGapMs) this.open.set(r.channel_id, { id: r.id, lastAt: r.last_at });
      else this.closeSession(r.id, r.last_at);
    }
  }

  static async open(path: string, o: LogOptions): Promise<ConversationLog> {
    return new ConversationLog(await openDb(path), o);
  }

  /** The current conversation's id in the main place (null before anyone has spoken). */
  get sessionId(): string | null {
    return this.sessionIn(this.o.channelId);
  }

  /** When someone last spoke in the main place's current conversation (null before anyone has spoken). */
  get lastAt(): number | null {
    return this.open.get(this.o.channelId)?.lastAt ?? null;
  }

  /** Where a conversation was (its place key), or null. */
  placeOf(sessionId: string): string | null {
    return (this.db.prepare('SELECT channel_id FROM sessions WHERE id = ?').get(sessionId) as { channel_id: string } | undefined)?.channel_id ?? null;
  }

  /** The main place's key. */
  get mainPlace(): string {
    return this.o.channelId;
  }

  /** The conversations going on now, in every place. */
  openSessions(): string[] {
    return [...this.open.values()].map((s) => s.id);
  }

  /** The current conversation in a place (null when none goes on there). */
  sessionIn(place: string): string | null {
    return this.open.get(place)?.id ?? null;
  }

  /** Remembers someone's name (the one shown last). */
  setPerson(id: string, name: string): void {
    this.db
      .prepare('INSERT INTO people (id, name, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at')
      .run(id, name, this.now());
  }

  /** A person's name, or null. */
  personName(id: string): string | null {
    return (this.db.prepare('SELECT name FROM people WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null;
  }

  /** Everyone known: id -> the name shown last. */
  people(): Record<string, string> {
    const rows = this.db.prepare('SELECT id, name FROM people').all() as { id: string; name: string }[];
    return Object.fromEntries(rows.map((r) => [r.id, r.name]));
  }

  /** The id of whoever has this name now (the latest, when several had it), or null. */
  personId(name: string): string | null {
    return (this.db.prepare('SELECT id FROM people WHERE name = ? ORDER BY updated_at DESC LIMIT 1').get(name) as { id: string } | undefined)?.id ?? null;
  }

  addUser(t: UserTurn): number {
    const at = t.startedAt ?? this.now();
    const sid = this.touch(at, t.place);
    return Number(
      this.db
        .prepare('INSERT INTO turns (session_id, role, speaker_id, text, started_at, ended_at, kind, source, voice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(sid, 'user', t.speakerId ?? null, t.text, at, t.endedAt ?? null, t.kind ?? null, t.source, t.voice && (t.voice.emotion || t.voice.event) ? JSON.stringify(t.voice) : null)
        .lastInsertRowid,
    );
  }

  addAssistant(t: AssistantTurn): number {
    const at = t.startedAt ?? this.now();
    const sid = this.touch(t.endedAt ?? at, t.place);
    return Number(
      this.db
        .prepare('INSERT INTO turns (session_id, role, text, started_at, ended_at, interrupted, header) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sid, 'assistant', t.text, at, t.endedAt ?? null, t.interrupted ? 1 : 0, t.header ? JSON.stringify(t.header) : null)
        .lastInsertRowid,
    );
  }

  /** Ends the conversation in a place (default: the main one; on shutdown, the end of a call). The next utterance starts a new one. */
  endSession(place = this.o.channelId): void {
    const s = this.open.get(place);
    if (!s) return;
    this.open.delete(place);
    this.closeSession(s.id, s.lastAt);
  }

  /** Ends the conversations nobody has spoken in for the gap (every place), and gives their ids. */
  endIdle(): string[] {
    const t = this.now();
    const ended: string[] = [];
    for (const [place, s] of [...this.open]) {
      if (t - s.lastAt < this.o.sessionGapMs) continue;
      this.endSession(place);
      ended.push(s.id);
    }
    return ended;
  }

  /**
   * The main place's last conversation, when it is over but ended less than withinMs ago (after a restart, the talk
   * just before it; 2026-12-18, the owner: she lost what they had just talked about); null otherwise.
   */
  lastEndedMain(withinMs: number): string | null {
    const r = this.db
      .prepare('SELECT id, last_at FROM sessions WHERE channel_id = ? AND ended_at IS NOT NULL ORDER BY last_at DESC LIMIT 1')
      .get(this.o.channelId) as { id: string; last_at: number } | undefined;
    return r && this.now() - r.last_at < withinMs ? r.id : null;
  }

  sessions(limit = 20): SessionRow[] {
    return this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turns
         FROM sessions s ORDER BY s.started_at DESC LIMIT ?`,
      )
      .all(limit) as SessionRow[];
  }

  turns(sessionId: string): TurnRow[] {
    return this.db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY started_at, id').all(sessionId) as TurnRow[];
  }

  /** Turns that may be material for memory, after afterId (rows marked as excluded are left out). */
  turnsAfter(sessionId: string, afterId: number): TurnRow[] {
    return this.db
      .prepare('SELECT * FROM turns WHERE session_id = ? AND id > ? AND memory_excluded = 0 ORDER BY started_at, id')
      .all(sessionId, afterId) as TurnRow[];
  }

  /** Turns that may be material for memory, numbered after afterId (in any conversation; for the diary). */
  turnsSince(afterId: number): TurnRow[] {
    return this.db.prepare('SELECT * FROM turns WHERE id > ? AND memory_excluded = 0 ORDER BY started_at, id').all(afterId) as TurnRow[];
  }

  /** Turns that may be material for memory, from `from` up to before `to` (in any conversation). */
  turnsBetween(from: number, to: number): TurnRow[] {
    return this.db
      .prepare('SELECT * FROM turns WHERE started_at >= ? AND started_at < ? AND memory_excluded = 0 ORDER BY started_at, id')
      .all(from, to) as TurnRow[];
  }

  /**
   * When that person last spoke before a time (null if never): whether this is a first meeting, and how many days it has been.
   * orUnknown: old turns without a speaker id count as theirs (for the owner).
   */
  lastSpokeBefore(speakerId: string, before: number, orUnknown = false): number | null {
    const r = this.db
      .prepare(`SELECT MAX(started_at) AS t FROM turns WHERE role = 'user' AND started_at < ? AND (speaker_id = ? ${orUnknown ? 'OR speaker_id IS NULL' : ''})`)
      .get(before, speakerId) as { t: number | null } | undefined;
    return r?.t ?? null;
  }

  /** When that person said something since a time (ms, oldest first). orUnknown: lines without a speaker id count (the owner). */
  spokeTimes(speakerId: string, since: number, orUnknown = false): number[] {
    return (
      this.db
        .prepare(`SELECT started_at AS t FROM turns WHERE role = 'user' AND started_at >= ? AND (speaker_id = ? ${orUnknown ? 'OR speaker_id IS NULL' : ''}) ORDER BY started_at`)
        .all(since, speakerId) as { t: number }[]
    ).map((r) => r.t);
  }

  /** How many times that person said something since a time (anywhere). */
  spokeSince(speakerId: string, since: number): number {
    const r = this.db.prepare(`SELECT COUNT(*) AS n FROM turns WHERE role = 'user' AND started_at >= ? AND speaker_id = ?`).get(since, speakerId) as { n: number } | undefined;
    return r?.n ?? 0;
  }

  /** Where that person last said something (the conversation's place), or null. */
  lastPlaceOf(speakerId: string): string | null {
    const r = this.db
      .prepare(`SELECT s.channel_id AS place FROM turns t JOIN sessions s ON s.id = t.session_id WHERE t.role = 'user' AND t.speaker_id = ? ORDER BY t.started_at DESC LIMIT 1`)
      .get(speakerId) as { place: string | null } | undefined;
    return r?.place ?? null;
  }

  /** Every conversation, oldest first. */
  allSessions(): SessionRow[] {
    return this.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM turns t WHERE t.session_id = s.id) AS turns
         FROM sessions s ORDER BY s.started_at`,
      )
      .all() as SessionRow[];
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

  /** By the time of an utterance, goes on with the current conversation or starts a new one, and returns its id. */
  private touch(at: number, place = this.o.channelId): string {
    const s = this.open.get(place);
    if (s && at - s.lastAt >= this.o.sessionGapMs) this.endSession(place);
    let cur = this.open.get(place);
    if (!cur) {
      const id = newSessionId(at);
      this.db.prepare('INSERT INTO sessions (id, channel_id, started_at, last_at) VALUES (?, ?, ?, ?)').run(id, place, at, at);
      cur = { id, lastAt: at };
      this.open.set(place, cur);
    } else if (at > cur.lastAt) {
      cur.lastAt = at;
      this.db.prepare('UPDATE sessions SET last_at = ? WHERE id = ?').run(at, cur.id);
    }
    return cur.id;
  }

  private closeSession(id: string, lastAt: number): void {
    this.db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(lastAt, id);
  }
}

function newSessionId(at: number): string {
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `ses_${stamp}_${randomBytes(2).toString('hex')}`;
}
