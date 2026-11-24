import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type Session } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Backups, ConversationLog, MemoryModule, MemoryStore, PersonaModule } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const owner: Session = { permissions: new Set(['memory']) };

describe('backup points', () => {
  it('copies the open databases; lists newest first; finds by number, id or name; keeps only the newest automatic ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'points-'));
    let t = new Date(2026, 10, 24, 22, 0).getTime();
    const log = await ConversationLog.open(join(dir, 'log.db'), { channelId: 'c', sessionGapMs: 1_800_000, now: () => t });
    const store = await MemoryStore.open(join(dir, 'memory.db'));
    log.addUser({ text: 'ねえ', kind: 'turn', source: 'voice', speakerId: 'owner', startedAt: t, endedAt: t + 500 });
    const b = new Backups(join(dir, 'backups'), { keepAuto: 2, now: () => t });
    const named = b.create({ log, store }, { name: 'before-test' });
    expect(named.bytes).toBeGreaterThan(0);
    expect(() => b.create({ log, store }, { name: 'before-test' })).toThrow(/already/);
    expect(() => b.create({ log, store }, { name: 'a b' })).toThrow(/letters, digits/);
    for (let i = 0; i < 3; i++) {
      t += 60_000;
      b.create({ log, store }, { auto: 'daily' });
    }
    const all = b.list();
    expect(all.map((p) => p.auto ?? p.name)).toEqual(['daily', 'daily', 'before-test']); // the oldest automatic one went
    expect(b.find('3')?.name).toBe('before-test');
    expect(b.find('before-test')?.id).toBe(named.id);
    expect(b.find(all[0]!.id)?.id).toBe(all[0]!.id);
    expect(b.madeToday('daily')).toBe(true);
    // the copy opens and has what was there
    const copy = await ConversationLog.open(join(dir, 'backups', named.id, 'log.db'), { channelId: 'c', sessionGapMs: 1_800_000 });
    expect(copy.allSessions()).toHaveLength(1);
    copy.close();
    log.close();
    store.close();
  });
});

describe('backup points in the memory module', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const kernel = (dataRoot: string) => new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, memory: { autoExtract: false } }, dataRoot }).add(new PersonaModule(), new MemoryModule());

  it('one daily point a day; restore goes back at the next start and keeps the state just before', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'memory-points-'));
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    let k = kernel(dataRoot);
    await k.start();
    const say = (text: string) => {
      vi.advanceTimersByTime(3000);
      k.services.get('memory').heard({ text, kind: 'turn', source: 'voice', durationMs: 500 });
    };
    say('ひとつめ');
    expect(await k.commands.exec('memory backup before-test', owner, io)).toBe(0);
    say('ふたつめ');
    expect(await k.commands.exec('memory restore before-test', owner, io)).toBe(0);
    expect(out.at(-1)).toMatch(/^goes back to .*-before-test at the next start: type restart/);
    expect(await k.commands.exec('memory restore nothing', owner, io)).toBe(1);
    await k.stop();

    // the next start (the same day): back to the point; no second daily point
    k = kernel(dataRoot);
    await k.start();
    const log = k.services.get('memory').log!;
    expect(log.turns(log.allSessions()[0]!.id).map((r) => r.text)).toEqual(['ひとつめ']);
    out.length = 0;
    expect(await k.commands.exec('memory backups', owner, io)).toBe(0);
    expect(out.map((l) => l.replace(/^ +\d+\. \S+ +[\d.]+ MB +/, ''))).toEqual(['auto (before-restore)', '"before-test"', 'auto (daily)']);
    expect(k.logs.recent().some((r) => /^went back to the point .*-before-test \(the state just before is the point .*-before-restore\)$/.test(r.msg))).toBe(true);
    await k.stop();
    expect(existsSync(join(dataRoot, 'brain.memory', 'backups', 'restore.json'))).toBe(false);
  });

  it('export and import give back every row, and the vectors bit for bit', async () => {
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    // the first place: a log, an event with a vector, a merged memory, a diary day
    const first = mkdtempSync(join(tmpdir(), 'memory-export-'));
    let k = kernel(first);
    await k.start();
    const mem = k.services.get('memory');
    vi.advanceTimersByTime(3000);
    mem.heard({ text: '歯医者にいった', kind: 'turn', source: 'voice', durationMs: 500 });
    mem.said({ text: 'えらいね', interrupted: false, header: { move: 'react', mood: 'happy' } });
    const store = mem.store!;
    const now = Date.now();
    const id = store.addEvent(
      { session_id: mem.log!.sessionId, origin: 'observed', occurred_at: now, occurred_precision: 'exact', summary: '今日、ユーザーは歯医者に行った。', body: '', participants: [], activity: '歯医者', outcome: 'neutral', actor: 'user', source_turn_from: 1, source_turn_to: 2, topic: '歯医者', details: ['痛かった'], quotes: [], open: false, open_note: null },
      now,
    );
    store.registerModel('bge-m3@q8', 3, now);
    const v = new Float32Array([0.1234567, -0.7654321, 1 / 3]);
    store.putVectors('bge-m3@q8', [{ eventId: id, vec: v }]);
    store.putDiary('2026-11-24', '歯医者の日。', 2, 10, now);
    const file = join(first, 'out', 'memory.json');
    // a Windows path is quoted: the backslash escapes outside quotes, as in a Linux shell
    expect(await k.commands.exec(`memory export '${file}'`, owner, io)).toBe(0);
    expect(out.at(-1)).toMatch(/^exported 1 conversations, 2 lines, 1 events, 0 merged memories, 1 diary days to .*memory\.json \(.* MB; it holds the conversations as they were: keep it private\)$/);
    const before = { log: mem.log!.dump(), memory: store.dump() };
    await k.stop();

    // another place: asked, then imported at the next start
    const second = mkdtempSync(join(tmpdir(), 'memory-import-'));
    k = kernel(second);
    await k.start();
    expect(await k.commands.exec(`memory import '${file}'`, owner, io)).toBe(0);
    expect(out.at(-1)).toMatch(/^imports 1 conversations, 2 lines, 1 events, 0 merged memories, 1 diary days at the next start: type restart/);
    expect(await k.commands.exec(`memory import '${join(second, 'nothing.json')}'`, owner, io)).toBe(1);
    await k.stop();
    k = kernel(second);
    await k.start();
    const m2 = k.services.get('memory');
    expect(m2.log!.dump()).toEqual(before.log);
    expect(m2.store!.dump()).toEqual(before.memory);
    expect([...m2.store!.vectors('bge-m3@q8').get(id)!]).toEqual([...v]);
    expect(k.logs.recent().some((r) => /^importing 1 conversations.*\(the state just before is the point .*-before-import\)$/.test(r.msg))).toBe(true);
    await k.stop();
  });
});
