import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationLog, MemoryModule, MemoryStore } from '../src/index.ts';

function setup(config: Record<string, unknown> = {}, dataRoot = mkdtempSync(join(tmpdir(), 'memory-'))) {
  const k = new Kernel({ config: { memory: config }, dataRoot });
  k.add(new MemoryModule());
  return { k, dataRoot, memory: () => k.services.get('memory') };
}

describe('the conversation log', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps both sides; a reply points back to the first of what it answered', async () => {
    const m = setup();
    await m.k.start();
    const mem = m.memory();
    mem.heard({ text: 'ねえ', kind: 'turn', source: 'voice', durationMs: 800, voice: { emotion: 'HAPPY' } });
    mem.heard({ text: 'きいてる？', kind: 'turn', source: 'text', durationMs: 0 });
    const first = mem.takeUserId();
    expect(mem.takeUserId()).toBeUndefined();
    vi.advanceTimersByTime(2000);
    const said = mem.said({ text: 'きいてるよ', interrupted: false, header: { move: 'tease', mood: 'smug' } });
    const rows = mem.log!.turns(mem.log!.sessionId!);
    expect(rows.map((r) => [r.id === first, r.role, r.speaker_id, r.text, r.source, r.voice ?? null])).toEqual([
      [true, 'user', 'owner', 'ねえ', 'voice', '{"emotion":"HAPPY"}'],
      [false, 'user', 'owner', 'きいてる？', 'text', null],
      [false, 'assistant', null, 'きいてるよ', null, null],
    ]);
    expect(rows[0]!.started_at).toBe(Date.now() - 2000 - 800);
    expect(rows[2]!.id).toBe(said);
    expect(rows[2]!.header).toBe('{"move":"tease","mood":"smug"}');
    expect(mem.currentSession()).toBe(mem.log!.sessionId);
    await m.k.stop();
  });

  it('a call that ended, or a long silence, starts a new conversation', async () => {
    const m = setup({ sessionGapMinutes: 30 });
    await m.k.start();
    const mem = m.memory();
    mem.heard({ text: 'ただいま', kind: 'turn', source: 'voice', durationMs: 500 });
    const a = mem.log!.sessionId;
    m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
    expect(mem.log!.sessionId).toBeNull();
    expect(mem.takeUserId()).toBeUndefined();
    mem.heard({ text: 'もどった', kind: 'turn', source: 'voice', durationMs: 500 });
    const b = mem.log!.sessionId;
    expect(b).not.toBe(a);
    vi.advanceTimersByTime(30 * 60_000);
    expect(mem.currentSession()).toBeNull();
    mem.heard({ text: 'おはよう', kind: 'turn', source: 'voice', durationMs: 500 });
    expect(mem.log!.sessionId).not.toBe(b);
    expect(mem.log!.allSessions().map((s) => s.ended_at !== null)).toEqual([true, true, false]);
    await m.k.stop();
  });

  it('after a restart, goes on with the conversation from a little while ago', async () => {
    const m = setup();
    await m.k.start();
    m.memory().heard({ text: 'ねえ', kind: 'turn', source: 'voice', durationMs: 500 });
    const id = m.memory().log!.sessionId;
    await m.k.stop();
    vi.advanceTimersByTime(60_000);
    const again = setup({}, m.dataRoot);
    await again.k.start();
    expect(again.memory().log!.sessionId).toBe(id);
    await again.k.stop();
  });

  it('opens the same tables the old bot made', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-'));
    const log = await ConversationLog.open(join(dir, 'log.db'), { channelId: 'c', sessionGapMs: 1000 });
    log.close();
    const store = await MemoryStore.open(join(dir, 'memory.db'));
    expect(store.eventCount()).toBe(0);
    store.close();
  });
});
