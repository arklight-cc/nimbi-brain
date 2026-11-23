import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmJsonRequest, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryModule, PersonaModule, RecallModule, type ContextSource, type ProactiveSource } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

/** Vectors by topic word: texts about the same thing are close. */
const WORDS = ['歯医者', '料理', '猫'];
const vec = (t: string) => {
  const v = new Float32Array([...WORDS.map((x) => (t.includes(x) ? 1 : 0)), 0.05]);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

const event = (topic: string, from: number, to: number, extra: Record<string, unknown> = {}) => ({
  topic,
  origin: 'observed',
  daysAgo: 0,
  precision: 'exact',
  summary: `今日、ユーザーは${topic}の話をした。`,
  body: '',
  participants: ['ユーザー'],
  activity: topic,
  outcome: 'neutral',
  actor: 'user',
  details: [],
  quotes: [],
  open: false,
  openNote: '',
  turnFrom: from,
  turnTo: to,
  ...extra,
});

function setup(o: { extraction: (ids: number[]) => unknown; lines?: { id?: number; role: 'user' | 'assistant'; text: string }[]; config?: Record<string, unknown> }) {
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, memory: { feelings: false, ...o.config } }, dataRoot: mkdtempSync(join(tmpdir(), 'recall-')) });
  const asked: LlmJsonRequest<unknown>[] = [];
  const sources: ContextSource[] = [];
  const proactive: ProactiveSource[] = [];
  const lines = o.lines ?? [];
  k.add(
    new PersonaModule(),
    new MemoryModule(),
    new RecallModule(),
    provider('llm', {
      forRole: () => ({
        name: 'fake',
        stream: async function* () {},
        json: async (req: LlmJsonRequest<unknown>) => {
          asked.push(req);
          if (req.schemaName === 'memory_extraction') return o.extraction([...req.messages[0]!.text.matchAll(/^\[(\d+)\]/gm)].map((x) => Number(x[1])));
          if (req.schemaName === 'assign_batch') return { items: [] }; // no answers: one at a time
          if (req.schemaName === 'activity_kind') return { kind: req.messages[0]!.text.split('\n').at(-1) };
          if (req.schemaName === 'same_story') return { same: 1, reason: 'つづき' };
          if (req.schemaName === 'merged_memory') return { topic: 'まとめ', text: '歯医者は来週。前は今週だった。' };
          return {};
        },
        listModels: async () => [],
      }),
    }),
    provider('embed', { model: 'fake@q8', embed: async (texts: string[]) => texts.map(vec) }),
    provider('talk', {
      dialogue: { lines },
      get lines() {
        return lines;
      },
      addContext: (s: ContextSource) => sources.push(s),
      addProactiveContext: (s: ProactiveSource) => proactive.push(s),
    }),
  );
  return { k, asked, sources, proactive, memory: () => k.services.get('memory'), logs: () => k.logs.recent().map((r) => r.msg) };
}

const say = async (m: ReturnType<typeof setup>, lines: [string, string][]) => {
  for (const [who, text] of lines) {
    // time passes between lines (background work finishes)
    await vi.advanceTimersByTimeAsync(3000);
    if (who === 'owner') m.memory().heard({ text, kind: 'turn', source: 'voice', durationMs: 900 });
    else m.memory().said({ text, interrupted: false });
  }
  await vi.advanceTimersByTimeAsync(0);
};

describe('recalling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('an ended call goes into long-term memory, and comes back when it fits what was said', async () => {
    const m = setup({ extraction: () => ({ events: [event('歯医者', 1, 2), event('料理', 3, 4)], facts: [], characterFacts: [], closed: [], skipped: [] }) });
    await m.k.start();
    await say(m, [
      ['owner', '歯医者いってきた'],
      ['her', 'えらいね'],
      ['owner', 'あと料理もした'],
      ['her', 'なにつくったの'],
    ]);
    m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
    await vi.advanceTimersByTimeAsync(0);
    const store = m.memory().store!;
    expect(store.kinds()).toEqual(['歯医者', '料理']);
    expect(store.memories().map((x) => x.text)).toEqual(['11月24日: 今日、ユーザーは歯医者の話をした。', '11月24日: 今日、ユーザーは料理の話をした。']);
    const c = await m.sources[0]!('歯医者どうだった？');
    expect(c?.memoryAt).toBe('system');
    expect(c?.memory).toContain('## 思い出した記録（最初の文が、いまの状態。そのあとは古い順の経緯）\n11月24日: 今日、ユーザーは歯医者の話をした。');
    expect(c?.earlier).toBeUndefined();
    const none = await m.sources[0]!('きょうは雨');
    expect(none?.memory).toBe('## 思い出した記録\nなし。この話に当たる記録は見つからなかった。\n- 覚えていないことを、覚えているように話さない。会話の中に出てこないことは、知らないと言う。');
    expect(m.logs().some((l) => l === 'organized memory (0 into a story, 2 new stories, new kinds 歯医者, 料理, merged again: 歯医者, 料理)')).toBe(true);
    await m.k.stop();
  });

  it('in a call: what fell out of the conversation is the mid-term; past its limit, the oldest goes to long-term memory', async () => {
    // the model finds one event in each of the owner's lines it is given
    const all = [event('歯医者', 1, 1), event('料理', 3, 3), event('猫', 5, 5)];
    const m = setup({
      extraction: (ids) => ({ events: all.filter((e) => ids.includes(e.turnFrom) && ids.includes(e.turnTo)), facts: [], characterFacts: [], closed: [], skipped: [] }),
      lines: [{ id: 5, role: 'user', text: '猫がね' }],
      config: { extractChars: 40, midChars: 50, midKeepChars: 40 },
    });
    await m.k.start();
    await say(m, [
      ['owner', '歯医者いってきたんだよね、けっこう痛かったけど、ちゃんと最後までがまんしたよ'],
      ['her', 'えらいね'],
      ['owner', 'あと料理もしたんだよ、カレーつくった。にんじんとじゃがいもを大きめに切ってみた'],
      ['her', 'なにつくったの'],
      ['owner', '猫がね、ずっとこっちみてる。さっきからまばたきもしないで、じっとこっちをみてるの'],
      ['her', 'かわいい'],
    ]);
    // two events of this call whose lines left the conversation: the mid-term (over 50 characters, the oldest goes)
    const store = m.memory().store!;
    expect(store.kinds()).toEqual(['歯医者']);
    const c = await m.sources[0]!('料理のこと');
    expect(c?.earlier).toBe('## この通話のはじめのほうで話したこと（要約。そのあとの会話は、下にそのまま続く）\n- 22時00分ごろ: 今日、ユーザーは料理の話をした。');
    expect(m.logs()).toContain('the mid-term was over 50 characters, so 1 older events went into long-term memory');
    // speaking first: searched with the last lines
    const p = await m.proactive[0]!('silence');
    expect(p?.earlier).toBe(c?.earlier);
    expect(p?.memory).toContain('思い出した記録');
    await m.k.stop();
  });
});
