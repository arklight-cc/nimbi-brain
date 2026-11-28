import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AloneModule, PersonaModule, type ContextSource } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });
const MIN = 60_000;

describe('time alone', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 28, 15, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(o: { random?: number; state?: string; dataRoot?: string; video?: boolean; kept?: { text: string; at: number }[] } = {}) {
    const kept = o.kept ?? [];
    const s = { channel: null as string | null, state: o.state ?? 'awake', asked: [] as string[], systems: [] as string[] };
    const contexts: ContextSource[] = [];
    const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') } }, dataRoot: o.dataRoot ?? mkdtempSync(join(tmpdir(), 'alone-')) });
    k.add(
      new PersonaModule(),
      new AloneModule({ random: () => o.random ?? 0.1 }),
      provider('voice', { get channelId() { return s.channel; } }),
      provider('sleep', { get state() { return s.state; } }),
      provider('memory', { store: { events: () => [{ topic: '歯医者', summary: 'ユーザーは歯医者に行った。', feeling: '', occurred_at: Date.now() - 60 * MIN }], diary: () => [], alone: () => [...kept], addAlone: (x: { text: string; at: number }) => void kept.push(x) } }),
      provider('talk', { addContext: (c: ContextSource) => contexts.push(c), addProactiveContext: () => {} }),
      ...(o.video ? [provider('video', {})] : []),
      provider('llm', {
        forRole: () => ({
          async *stream(req: { system: { text: string }[]; messages: { text: string }[] }) {
            s.asked.push(req.messages[0]!.text);
            s.systems.push(req.system[0]!.text);
            yield '歯医者の話を思い出して、次に出すなぞなぞを考えてた。';
          },
        }),
      }),
    );
    return { k, s, contexts, logs: () => k.logs.recent().map((r) => r.msg) };
  }

  it('alone an hour (awake, no call): she does something, told with her next replies, a few times', async () => {
    const a = setup();
    await a.k.start();
    await vi.advanceTimersByTimeAsync(50 * MIN);
    expect(a.s.asked).toEqual([]); // not alone long enough
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(a.s.asked).toHaveLength(1);
    expect(a.s.asked[0]).toContain('- 歯医者: ユーザーは歯医者に行った。');
    expect(a.logs()).toContain('time alone: "歯医者の話を思い出して、次に出すなぞなぞを考えてた。"');
    // one per stretch alone
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(a.s.asked).toHaveLength(1);
    // her next replies get it (six of them), with how long ago
    const notes = [];
    for (let i = 0; i < 7; i++) notes.push((await a.contexts[0]!('x'))?.note);
    expect(notes[0]).toBe('ひとりで（1時間前）: 歯医者の話を思い出して、次に出すなぞなぞを考えてた。');
    expect(notes.filter(Boolean)).toHaveLength(6);
    await a.k.stop();
  });

  it('not while asleep, in a call, or past the day\'s limit; talk starts a new stretch', async () => {
    const a = setup({ state: 'asleep' });
    await a.k.start();
    await vi.advanceTimersByTimeAsync(120 * MIN);
    expect(a.s.asked).toEqual([]);
    a.s.state = 'awake';
    a.s.channel = 'call';
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(a.s.asked).toEqual([]);
    a.s.channel = null;
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(a.s.asked).toHaveLength(1);
    // each talk starts a new stretch; three a day at most
    for (let i = 0; i < 3; i++) {
      a.k.bus.emit('brain.said', { text: 'x', via: 'text', proactive: false, said: 'x' } as never);
      await vi.advanceTimersByTimeAsync(70 * MIN);
    }
    expect(a.s.asked).toHaveLength(3);
    await a.k.stop();
  });

  it('what she can do comes from the services there are: a tool turned on moves it from cannot to can', async () => {
    const without = setup();
    await without.k.start();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(without.s.systems[0]).toMatch(/^ひとりの時間を書く。できる: 考える、日記を読む \/ できない: 動画を見る\n/);
    await without.k.stop();
    const withVideo = setup({ video: true });
    await withVideo.k.start();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(withVideo.s.systems[0]).toMatch(/^ひとりの時間を書く。できる: 考える、日記を読む、動画を見る \/ できない: なし\n/);
    await withVideo.k.stop();
  });

  it('kept over a restart: still told with replies', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'alone-'));
    const kept: { text: string; at: number }[] = [];
    const a = setup({ dataRoot, kept });
    await a.k.start();
    await vi.advanceTimersByTimeAsync(60 * MIN);
    await a.k.stop();
    expect(kept.map((x) => x.text)).toEqual(['歯医者の話を思い出して、次に出すなぞなぞを考えてた。']); // in memory
    const b = setup({ dataRoot, kept });
    await b.k.start();
    expect((await b.contexts[0]!('x'))?.note).toContain('なぞなぞを考えてた');
    await b.k.stop();
  });

  it('an old alone.json goes into memory once, and is renamed', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'alone-'));
    mkdirSync(join(dataRoot, 'brain.alone'), { recursive: true });
    writeFileSync(join(dataRoot, 'brain.alone', 'alone.json'), JSON.stringify([{ text: '日記を読み返してた。', at: Date.now() - 30 * MIN }]));
    const kept: { text: string; at: number }[] = [];
    const a = setup({ dataRoot, kept });
    await a.k.start();
    expect(kept.map((x) => x.text)).toEqual(['日記を読み返してた。']);
    expect(existsSync(join(dataRoot, 'brain.alone', 'alone.json'))).toBe(false);
    expect(existsSync(join(dataRoot, 'brain.alone', 'alone.json.old'))).toBe(true);
    expect((await a.contexts[0]!('x'))?.note).toContain('日記を読み返してた。');
    await a.k.stop();
  });
});
