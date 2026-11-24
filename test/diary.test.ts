import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmProvider } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { buildDiary, ConversationLog, loadLang, loadPersona, MemoryStore, memoryWords } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const w = memoryWords(loadPersona(join(fixtures, 'persona-ja')), loadLang(join(fixtures, 'lang-ja')));

describe('the diary', () => {
  it('leaves out every conversation still going on, in any place (a channel did not write the day again every minute)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'diary-'));
    const at = new Date(2026, 10, 24, 22, 0).getTime();
    const log = await ConversationLog.open(join(dir, 'log.db'), { channelId: 'main', sessionGapMs: 60_000, now: () => at });
    const store = await MemoryStore.open(join(dir, 'memory.db'));
    log.addUser({ text: 'チャンネルで話してる', source: 'text', place: 'ch:1', startedAt: at });
    let calls = 0;
    const llm = { json: async () => (calls++, { line: '書いた。' }) } as unknown as LlmProvider;
    const r = await buildDiary(w, llm, log, store, { exclude: log.openSessions(), now: at });
    expect(r.built).toEqual([]);
    expect(calls).toBe(0);
    // once it has ended, the day is written
    log.endSession('ch:1');
    const r2 = await buildDiary(w, llm, log, store, { exclude: log.openSessions(), now: at });
    expect(r2.built.map((b) => b.day)).toEqual(['2026-11-24']);
    log.close();
    store.close();
  });

  it('a day of talk in several places: each stretch says where, with whom', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'diary-'));
    const at = new Date(2026, 10, 24, 22, 0).getTime();
    const log = await ConversationLog.open(join(dir, 'log.db'), { channelId: 'main', sessionGapMs: 60_000, now: () => at });
    const store = await MemoryStore.open(join(dir, 'memory.db'));
    log.setPerson('u2', 'たなか');
    log.setPerson('ch:1', '雑談');
    log.addUser({ text: 'ただいま', source: 'voice', startedAt: at });
    log.addUser({ text: 'ゲームしよ', source: 'text', speakerId: 'u2', place: 'dm:u2', startedAt: at + 1000 });
    log.addUser({ text: 'みんないる？', source: 'text', speakerId: 'u2', place: 'ch:1', startedAt: at + 2000 });
    for (const p of log.openSessions().map((id) => log.placeOf(id)!)) log.endSession(p);
    const asked: string[] = [];
    const llm = { json: async (req: { messages: { text: string }[] }) => (asked.push(req.messages[0]!.text), { line: '書いた。' }) } as unknown as LlmProvider;
    await buildDiary(w, llm, log, store, { now: at, names: log.people() });
    expect(asked[0]).toContain('【通話】\n[22:00] ユーザー: ただいま\n【たなかとDM】\n[22:00] たなか: ゲームしよ\n【#雑談】\n[22:00] たなか: みんないる？');
    log.close();
    store.close();
  });
});
