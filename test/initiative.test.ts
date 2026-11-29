import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmRequest, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkChance, contentAfterSmallTalk, mutterChance, pursueWait, usualPace, InitiativeModule, isFarewell, loadLang, loadPersona, PersonaModule, proactiveStyle, speakChance, weakChance, type ContextSource, type ProactiveSource } from '../src/index.ts';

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
    // 0.6: the wait factor (waitBase 1.6 - 0.6) is 1, so the header's waits are the waits
    provider('liveliness', { value: 0.6, parts: () => ({}), silence: () => {} }),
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

  it('a goodbye keeps her quiet until they speak, or until the next call', async () => {
    const s = setup();
    await s.k.start();
    s.heard('turn', 'じゃあおやすみ');
    s.said('short');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.state.spoke).toEqual([]);
    s.k.bus.emit('voice.left', { channelId: 'c1', reason: 'asked' });
    s.k.bus.emit('voice.joined', { channelId: 'c1', rejoin: false });
    s.said('short'); // her word on being called in
    await vi.advanceTimersByTimeAsync(6000);
    expect(s.state.spoke).toEqual(['silence']);
    await s.k.stop();
  });

  it('a low score means not now: it looks again when the silence is half as long again', async () => {
    const s = setup({}, { score: '20', random: 0.7 });
    await s.k.start();
    s.said('normal'); // 10 s (× 1.1 by the dice)
    await vi.advanceTimersByTimeAsync(11_100);
    // check: -1.2 + 2·(1 - e^(-11/20)) -> 41%; mutter: -1.8 + 1.5·0.42 - 1·0.6 -> 15%; topic: -0.5 + 2·0.6 - 1 + 4·(0.2 - 0.5) -> 18%
    // the die 0.7: past 41% + 59%·15% + 59%·85%·18% = 59%
    expect(s.logs().at(-1)).toBe('  not speaking first yet (quiet 11 s; the moment 20/100, lively 0.60, closeness 0, thin 1, unanswered 0 -> check 41%, mutter 15%, topic 18%; looking again at 17 s)');
    await vi.advanceTimersByTimeAsync(5500);
    expect(s.seen).toHaveLength(2);
    expect(s.seen[1]!.messages[0]!.text).toContain('（17秒黙っている。）');
    await s.k.stop();
  });

  it('her question gets no answer: she follows it up soon, saying it another way', async () => {
    const s = setup();
    await s.k.start();
    s.k.bus.emit('brain.said', { said: 'きょうゲームする？', proactive: false, wait: 'long', via: 'voice' });
    // not the long wait: their usual time to answer is not known yet, so 2 s × 2 = 4 s
    await vi.advanceTimersByTimeAsync(3900);
    expect(s.state.spoke).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.state.spoke).toEqual(['silence']);
    expect((await s.proactive[0]!('silence'))?.note).toBe('言い直す。');
    expect(s.logs().some((l) => l.startsWith('  speaking first: following up her question') && l.includes(', her question waits'))).toBe(true);
    await s.k.stop();
  });

  it('learns how long the owner takes to answer, and does not rush someone who takes their time', async () => {
    const s = setup();
    await s.k.start();
    for (let i = 0; i < 3; i++) {
      s.said('long');
      await vi.advanceTimersByTimeAsync(6000); // they answer after 6 s
      s.k.bus.emit('hear.start', { at: 0 });
      s.heard('turn', 'そうだね、それでさ');
    }
    s.said('short'); // 5 s, but they usually take 6 s: at least 6 × 1.5 = 9 s
    await vi.advanceTimersByTimeAsync(8900);
    expect(s.state.spoke).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(s.state.spoke).toEqual(['silence']);
    expect(s.logs().some((l) => l.includes('they usually answer in 6 s'))).toBe(true);
    await s.k.stop();
  });

  it('sometimes she mutters to herself; no answer to a mutter is not counted as being ignored', async () => {
    const s = setup({ minGapSec: 0 }, { random: 0.6 });
    await s.k.start();
    s.said('long'); // 25 s × 1.05
    await vi.advanceTimersByTimeAsync(26_400);
    // check 56%, mutter 21% of the rest: the die 0.6 falls on the mutter
    expect(s.state.spoke).toEqual(['silence']);
    expect((await s.proactive[0]!('silence'))?.note).toBe('つぶやく。');
    s.k.bus.emit('brain.said', { said: 'ねむ……', proactive: true, wait: 'short', via: 'voice' });
    await vi.advanceTimersByTimeAsync(5500);
    expect(s.logs().some((l) => l === '  spoke first and got no answer (waited 5 s; she only muttered, so not counted as ignored); waiting longer before the next')).toBe(true);
    await s.k.stop();
  });

  it('speaking first, she chose to say nothing: not counted as an unanswered line', async () => {
    const s = setup({ minGapSec: 0 }, { random: 0.6 });
    await s.k.start();
    s.said('long');
    await vi.advanceTimersByTimeAsync(26_400);
    expect(s.state.spoke).toEqual(['silence']);
    await s.proactive[0]!('silence');
    s.k.bus.emit('brain.said', { said: '', proactive: true, move: 'silent', wait: 'short', via: 'voice' });
    await vi.advanceTimersByTimeAsync(5500);
    expect(s.logs()).toContain('  she chose to say nothing, so it is not counted as speaking first');
    expect(s.logs().some((l) => l.startsWith('  spoke first and got no answer'))).toBe(false);
    await s.k.stop();
  });

  it('two ways to speak first: checking on them when not close, a topic more often when close', async () => {
    const w = persona.initiative!.chance;
    const c = (stage: number, quietSec: number) => Math.round(checkChance(w, { stage, quietSec, ignored: 0, unheard: false }) * 100);
    expect([c(0, 10), c(0, 30), c(3, 10), c(3, 30)]).toEqual([40, 59, 10, 19]);
    const t = (stage: number) => Math.round(speakChance(w, { lively: 0.3, stage, weak: 0, ignored: 0, score: 50 }) * 100);
    expect([t(0), t(3)]).toEqual([52, 87]);
  });

  it('no answer to speaking first: she may again, later each time; after four in a row she waits for them', async () => {
    // the dice low: each time she is asked, she speaks
    const s = setup({ minGapSec: 0 }, { random: 0.1 });
    await s.k.start();
    s.said('short');
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.state.spoke).toHaveLength(1);
    s.said('short'); // her line ended; the owner says nothing
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.logs().some((l) => /^ {2}spoke first and got no answer \(waited \d+ s\); waiting longer before the next$/.test(l))).toBe(true);
    // the next comes, later (the wait doubled; the dice also shorten it a little)
    await vi.advanceTimersByTimeAsync(6000);
    expect(s.state.spoke).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(s.state.spoke).toHaveLength(2);
    // more lines with no answer: then quiet until they speak
    for (let i = 0; i < 3; i++) {
      s.said('short');
      await vi.advanceTimersByTimeAsync(100_000);
    }
    expect(s.logs().some((l) => l.includes('got no answer 4 times in a row, so quiet until they speak'))).toBe(true);
    const spoken = s.state.spoke.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.state.spoke).toHaveLength(spoken);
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

  it('right after a greeting she speaks first soon, with a topic about them', async () => {
    const s = setup();
    await s.k.start();
    expect(await s.proactive[0]!('greet')).toBeUndefined();
    s.k.bus.emit('brain.said', { said: 'やっほー', proactive: true, wait: 'long', via: 'voice' }); // her greeting
    s.heard('dropped'); // a sound came back (so they hear her), but no words
    await vi.advanceTimersByTimeAsync(5100); // short (5 s), not the long the header chose
    expect(s.state.spoke).toEqual(['silence']);
    expect((await s.proactive[0]!('silence'))?.note).toBe('あいさつのあと。');
    // only once: the next time is as usual
    expect((await s.proactive[0]!('silence'))?.note).not.toBe('あいさつのあと。');
    await s.k.stop();
  });

  it('her greeting gets nothing back at all: soon she likely checks they can hear her', async () => {
    const s = setup({}, { random: 0.5 });
    await s.k.start();
    await s.proactive[0]!('arrive');
    s.k.bus.emit('brain.said', { said: 'きたよ', proactive: true, wait: 'normal', via: 'voice' }); // short after a greeting: 5 s
    await vi.advanceTimersByTimeAsync(4900);
    expect(s.state.spoke).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    // check: -1.2 + 2·(1 - e^(-5/20)) + 1.5 (nothing back) = 0.74 -> 68% > the die 0.5
    expect(s.state.spoke).toEqual(['silence']);
    expect((await s.proactive[0]!('silence'))?.note).toBe('聞こえてるか確かめる。');
    expect(s.logs().some((l) => l.includes('speaking first: checking they can hear her') && l.includes('check 68%'))).toBe(true);
    await s.k.stop();
  });

  it('tells the reply when answers have been thin, likelier the more in a row, and picks how to speak first', async () => {
    // the dice say 0.8: 1 - e^(-n / 1.5) is 49% for one, 74% for two, 86% for three
    const s = setup({}, { random: 0.8 });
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

describe('the chances', () => {
  const w = persona.initiative!.chance;
  it('speaking first: lively talk and a good moment raise it; thin answers and no answer lower it', () => {
    const at = (o: Partial<Parameters<typeof speakChance>[1]>) => Math.round(speakChance(w, { lively: 0.5, stage: 0, weak: 0, ignored: 0, score: 50, ...o }) * 100);
    expect(at({})).toBe(62); // -0.5 + 2·0.5
    expect(at({ lively: 0.94, score: 80 })).toBe(93);
    expect(at({ lively: 0.15, weak: 3, score: 30 })).toBe(2);
    expect(at({ ignored: 1 })).toBe(45);
    expect(at({ score: null })).toBe(62); // no judge: its part is left out
  });
  it('muttering: likelier the longer the silence, less when lively or her question waits; their usual pace', () => {
    const m = (quietSec: number, lively: number, asked = false) => Math.round(mutterChance(w, { quietSec, lively, asked }) * 100);
    expect([m(10, 0), m(60, 0), m(60, 0.8), m(60, 0, true)]).toEqual([23, 41, 24, 9]);
    expect(usualPace([3, 1, 8])).toBe(3);
    expect(usualPace([3, 1])).toBeNull();
  });
  it('following up her question: by their time to answer her questions once known, else their usual pace', () => {
    expect(pursueWait(w, [], [])).toBe(4); // 2 s x 2
    expect(pursueWait(w, [5], [1, 2, 3])).toBe(4); // too few of those yet: 2 x 2
    expect(pursueWait(w, [5, 6, 4], [1, 2, 3])).toBeCloseTo(6); // 5 x 1.2
    expect(pursueWait(w, [20, 25, 30], [])).toBe(10); // at most
    expect(pursueWait(w, [0.5, 1, 1], [])).toBe(2); // at least
  });
  it('thin answers: 1 - e^(-n / 1.5)', () => {
    expect([0, 1, 2, 3].map((n) => Math.round(weakChance(w, n) * 100))).toEqual([0, 49, 74, 86]);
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
