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
];

export type UserTurn = {
  text: string;
  speakerId?: string;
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
  /** Where the conversation is (one name per log). */
  channelId: string;
  /** After this long with nobody speaking, the next utterance starts a new conversation (session). */
  sessionGapMs: number;
  now?: () => number;
};

export class ConversationLog {
  private session: { id: string; lastAt: number } | null = null;
  private readonly now: () => number;

  private constructor(
    private readonly db: Db,
    private readonly o: LogOptions,
  ) {
    this.now = o.now ?? Date.now;
    migrate(db, SCHEMA);
    // A conversation from a little while ago goes on (a restart alone does not start a new one)
    const last = db
      .prepare('SELECT id, last_at FROM sessions WHERE channel_id = ? AND ended_at IS NULL ORDER BY last_at DESC LIMIT 1')
      .get(o.channelId) as { id: string; last_at: number } | undefined;
    if (last && this.now() - last.last_at < o.sessionGapMs) this.session = { id: last.id, lastAt: last.last_at };
    else if (last) this.closeSession(last.id, last.last_at);
  }

  static async open(path: string, o: LogOptions): Promise<ConversationLog> {
    return new ConversationLog(await openDb(path), o);
  }

  /** The current conversation's id (null before anyone has spoken). */
  get sessionId(): string | null {
    return this.session?.id ?? null;
  }

  /** When someone last spoke in the current conversation (null before anyone has spoken). */
  get lastAt(): number | null {
    return this.session?.lastAt ?? null;
  }

  addUser(t: UserTurn): number {
    const at = t.startedAt ?? this.now();
    const sid = this.touch(at);
    return Number(
      this.db
        .prepare('INSERT INTO turns (session_id, role, speaker_id, text, started_at, ended_at, kind, source, voice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(sid, 'user', t.speakerId ?? null, t.text, at, t.endedAt ?? null, t.kind ?? null, t.source, t.voice && (t.voice.emotion || t.voice.event) ? JSON.stringify(t.voice) : null)
        .lastInsertRowid,
    );
  }

  addAssistant(t: AssistantTurn): number {
    const at = t.startedAt ?? this.now();
    const sid = this.touch(t.endedAt ?? at);
    return Number(
      this.db
        .prepare('INSERT INTO turns (session_id, role, text, started_at, ended_at, interrupted, header) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(sid, 'assistant', t.text, at, t.endedAt ?? null, t.interrupted ? 1 : 0, t.header ? JSON.stringify(t.header) : null)
        .lastInsertRowid,
    );
  }

  /** Ends the conversation (on shutdown and the like). The next utterance starts a new one. */
  endSession(): void {
    if (!this.session) return;
    this.closeSession(this.session.id, this.session.lastAt);
    this.session = null;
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
  private touch(at: number): string {
    const s = this.session;
    if (s && at - s.lastAt >= this.o.sessionGapMs) this.endSession();
    if (!this.session) {
      const id = newSessionId(at);
      this.db.prepare('INSERT INTO sessions (id, channel_id, started_at, last_at) VALUES (?, ?, ?, ?)').run(id, this.o.channelId, at, at);
      this.session = { id, lastAt: at };
    } else if (at > this.session.lastAt) {
      this.session.lastAt = at;
      this.db.prepare('UPDATE sessions SET last_at = ? WHERE id = ?').run(at, this.session.id);
    }
    return this.session.id;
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
