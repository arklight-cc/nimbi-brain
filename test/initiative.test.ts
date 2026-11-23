import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmRequest, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentAfterSmallTalk, InitiativeModule, isFarewell, loadLang, loadPersona, PersonaModule, proactiveStyle, type ContextSource, type ProactiveSource } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const persona = loadPersona(join(fixtures, 'persona-ja'));
const lang = loadLang(join(fixtures, 'lang-ja'));
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

function setup(config: Record<string, unknown> = {}, o: { score?: string; random?: number } = {}) {
  const state = { busy: false, speaking: false, playing: false, channel: 'c1' as string | null, owner: 'c1' as string | null, spoke: [] as string[] };
  const contexts: ContextSource[] = [];
  const proactive: ProactiveSource[] = [];
  const talk = {
    get busy() {
      return state.busy;
    },
    hear: () => {},
    speakUp: (kind = 'silence') => {
      if (state.busy) return false;
      state.spoke.push(kind);
      return true;
    },
    interrupt: () => {},
    forget: () => {},
    addContext: (s: ContextSource) => contexts.push(s),
    addProactiveContext: (s: ProactiveSource) => proactive.push(s),
    lines: [
      { role: 'user', text: 'きょうは暇' },
      { role: 'assistant', text: 'じゃあ遊ぼ' },
    ],
    yieldMs: () => ({ general: 0, stopWord: 0 }),
  };
  const seen: LlmRequest[] = [];
  const llm = {
    forRole: () => ({
      name: 'judge',
      async *stream(req: LlmRequest) {
        seen.push(req);
        yield o.score ?? '100';
      },
      json: async () => ({}) as never,
      listModels: async () => [],
    }),
  };
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, initiative: config }, dataRoot: mkdtempSync(join(tmpdir(), 'init-')) });
  k.add(
    new PersonaModule(),
    new InitiativeModule({ random: () => o.random ?? 0.5 }),
    provider('talk', talk),
    provider('llm', llm),
    provider('hearing', { get speaking() { return state.speaking; } }),
    provider('speech', { get playing() { return state.playing; } }),
    provider('voice', { get channelId() { return state.channel; }, ownerChannel: () => state.owner }),
  );
  const said = (wait?: string) => k.bus.emit('brain.said', { said: 'x', proactive: false, wait, via: 'voice' });
  const heard = (kind: 'turn' | 'backchannel' | 'dropped', text = '', via: 'voice' | 'text' = 'voice', laughed = false) =>
    k.bus.emit('brain.heard', { kind, text, durationMs: 500, duringSpeech: false, laughed, via });
  return { k, state, seen, said, heard, contexts, proactive, logs: () => k.logs.recent().map((r) => r.msg) };
}

describe('speaking first', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('after the wait the header chose, asks the judge and speaks first', async () => {
    const s = setup();
    await s.k.start();
    s.said('short'); // 5 s
    await vi.advanceTimersByTimeAsync(4900);
    expect(s.state.spoke).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.state.spoke).toEqual(['silence']);
    expect(s.seen[0]!.system[0]!.text).toBe('話しかけるのが自然か、0〜100 で答える。');
    expect(s.seen[0]!.messages[0]!.text).toBe('相手: きょうは暇\nわたし: じゃあ遊ぼ\n（5秒黙っている。）');
    await s.k.stop();
  });

  it('never with wait none, after a goodbye, or in an empty call', async () => {
    const s = setup();
    await s.k.start();
    s.said('none');
    await vi.advanceTimersByTimeAsync(60_000);
    s.heard('turn', 'じゃあおやすみ');
    s.said('short');
    await vi.advanceTimersByTimeAsync(60_000);
    s.heard('turn', 'やっぱりまだ起きてる');
    s.state.owner = null;
    s.said('short');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.state.spoke).toEqual([]);
    await s.k.stop();
  });

  it('a low score means not now: it looks again when the silence has doubled', async () => {
    const s = setup({}, { score: '20', random: 0.5 });
    await s.k.start();
    s.said('normal'); // 10 s
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.logs().at(-1)).toBe('  not speaking first yet (quiet 10 s; the moment 20/100 -> 20%; looking again at 20 s)');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.seen).toHaveLength(2);
    expect(s.seen[1]!.messages[0]!.text).toContain('（20秒黙っている。）');
    await s.k.stop();
  });

  it('no answer to speaking first: no chasing, and the next wait doubles', async () => {
    const s = setup({ minGapSec: 0 });
    await s.k.start();
    s.said('short');
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.state.spoke).toHaveLength(1);
    s.said('short'); // her line ended; the owner says nothing
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.logs().at(-1)).toBe('  spoke first and got no answer, so not chasing (waited 5 s)');
    s.heard('dropped'); // a short sound: not an answer, but the timer starts again, twice as long
    await vi.advanceTimersByTimeAsync(9900);
    expect(s.state.spoke).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.logs().at(-1)).toBe('  spoke first and got no answer, so not chasing (waited 10 s)');
    await s.k.stop();
  });

  it('waits while the owner is typing or talking, and keeps a gap between times', async () => {
    const s = setup({ minGapSec: 30 });
    await s.k.start();
    s.k.bus.emit('text.typing', {} as never);
    s.said('short');
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.state.spoke).toEqual([]); // typing: looks again at 13 s
    await vi.advanceTimersByTimeAsync(8000);
    expect(s.state.spoke).toEqual(['silence']);
    s.heard('turn', 'それでさ、きのうの話なんだけど');
    s.said('short');
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.state.spoke).toHaveLength(1); // 5 s since the last time: waits 25 s more
    await vi.advanceTimersByTimeAsync(24_900);
    expect(s.state.spoke).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.state.spoke).toHaveLength(2);
    s.k.bus.emit('hear.start', { at: 0 }); // they start talking: cancelled
    s.said('short');
    s.k.bus.emit('hear.start', { at: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.state.spoke).toHaveLength(2);
    await s.k.stop();
  });

  it('tells the reply when answers have been thin, and picks how to speak first', async () => {
    const s = setup({ weakAfter: 3 });
    await s.k.start();
    const note = async () => (await s.contexts[0]!('x'))?.note;
    s.heard('backchannel', 'うん');
    s.heard('turn', 'まあね');
    expect(await note()).toBeUndefined();
    s.heard('dropped');
    expect(await note()).toBe('反応が薄い。');
    expect((await s.proactive[0]!('silence'))?.note).toBe('反応が薄い。今回は候補から話す。'); // thin: only the weighted style
    expect(await s.proactive[0]!('greet')).toBeUndefined();
    s.heard('backchannel', 'はは', 'voice', true); // laughter is an answer
    expect(await note()).toBeUndefined();
    await s.k.stop();
  });
});

describe('the words it uses', () => {
  it('styles by weight, goodbyes, content after set phrases', () => {
    const t = persona.initiative!;
    expect(proactiveStyle(t, false, () => 0.1).text).toBe('続きで');
    expect(proactiveStyle(t, false, () => 0.9)).toEqual({ text: '候補から', note: '今回は候補から話す。', useTopics: true });
    expect(isFarewell('じゃあね、おやすみー', lang.phrases!)).toBe(true);
    expect(isFarewell('BYE', lang.phrases!)).toBe(true);
    expect(contentAfterSmallTalk('うん、そう！', lang.phrases!)).toBe(0);
    expect(contentAfterSmallTalk('こんにちは、ゲームしてた', lang.phrases!)).toBe(6);
  });
});
