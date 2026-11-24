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
});
