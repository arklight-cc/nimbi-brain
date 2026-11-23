import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmJsonRequest, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationLog, MemoryModule, MemoryStore, PersonaModule } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

/** answer: what the memory model returns for each request. */
function setup(config: Record<string, unknown> = {}, dataRoot = mkdtempSync(join(tmpdir(), 'memory-')), answer?: (req: LlmJsonRequest<unknown>) => unknown) {
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, memory: config }, dataRoot });
  const asked: LlmJsonRequest<unknown>[] = [];
  k.add(new PersonaModule(), new MemoryModule());
  if (answer)
    k.add(
      provider('llm', {
        forRole: () => ({
          name: 'fake',
          stream: async function* () {},
          json: async (req: LlmJsonRequest<unknown>) => (asked.push(req), answer(req)),
          listModels: async () => [],
        }),
      }),
    );
  return { k, dataRoot, asked, memory: () => k.services.get('memory'), logs: () => k.logs.recent().map((r) => r.msg) };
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

  it('when the call ends, takes out what to remember, and checks it', async () => {
    const m = setup({ feelings: false }, undefined, (req) =>
      req.schemaName !== 'memory_extraction'
        ? {}
        : {
            events: [
              { topic: 'あいさつ', origin: 'observed', daysAgo: 0, precision: 'exact', summary: '今日、通話を始めた。', body: '', participants: [], activity: '通話', outcome: 'neutral', actor: 'user', details: [], quotes: [], open: false, openNote: '', turnFrom: 1, turnTo: 2 },
              {
                topic: '歯医者',
                origin: 'observed',
                daysAgo: 0,
                precision: 'exact',
                summary: '今日、ユーザーは歯医者の予約をした。',
                body: '',
                participants: ['ユーザー'],
                activity: '歯医者',
                outcome: 'neutral',
                actor: 'user',
                details: [],
                quotes: [{ speaker: 'user', text: '来週の月曜に歯医者', replyTo: '' }, { speaker: 'user', text: '言っていないこと', replyTo: '' }],
                open: true,
                openNote: '歯医者に行く',
                turnFrom: 3,
                turnTo: 4,
              },
            ],
            facts: [{ key: '体調', short: '今日は眠い', body: '', basis: 'explicit', turn: 3 }],
            characterFacts: [],
            closed: [],
            skipped: [],
          },
    );
    await m.k.start();
    const mem = m.memory();
    for (const [who, text] of [['owner', 'こんにちは'], ['her', 'やっほー'], ['owner', '来週の月曜に歯医者いくんだよね'], ['her', 'えー、こわいね']]) {
      vi.advanceTimersByTime(3000);
      if (who === 'owner') mem.heard({ text: text!, kind: 'turn', source: 'voice', durationMs: 900 });
      else mem.said({ text: text!, interrupted: false });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(m.asked).toHaveLength(0); // not due yet: the conversation goes on and little piled up
    m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
    await vi.advanceTimersByTimeAsync(0);
    // the date the owner said was lost from the event: asked again once, then added to the details
    expect(m.asked.map((r) => r.schemaName)).toEqual(['memory_extraction', 'memory_extraction', 'diary_line']); // and the day's diary
    expect(m.asked[0]!.messages[0]!.text).toContain('[3] 22:00 ユーザー: 来週の月曜に歯医者いくんだよね');
    expect(m.asked[1]!.messages[0]!.text).toContain('直すこと:\n- 「歯医者」: 日付「来週の月曜」がない');
    const store = mem.store!;
    const events = store.events();
    expect(events.map((e) => [e.topic, e.open, e.details, e.quotes.map((q) => q.text)])).toEqual([['歯医者', true, ['来週の月曜（元の発言の日付）'], ['来週の月曜に歯医者']]]);
    expect(store.facts()).toEqual([]); // a state for that day only
    expect(m.logs().some((l) => l.startsWith('remembered (4 lines): events "歯医者" (going on); facts none;'))).toBe(true);
    await m.k.stop();
  });
});

