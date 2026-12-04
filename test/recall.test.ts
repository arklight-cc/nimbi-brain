import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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

function setup(o: { extraction: (ids: number[]) => unknown; lines?: { id?: number; role: 'user' | 'assistant'; text: string }[]; config?: Record<string, unknown>; relation?: () => Record<string, unknown>; dataRoot?: string }) {
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, memory: { feelings: false, ...o.config } }, dataRoot: o.dataRoot ?? mkdtempSync(join(tmpdir(), 'recall-')) });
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
          if (req.schemaName === 'diary_line') return { line: 'ユーザーは歯医者に行った。' };
          if (req.schemaName === 'relation_change' && o.relation) return o.relation();
          if (req.schemaName === 'relation_change') return { change: 'closer', strength: 2, reason: '一緒に笑った', note: '話しやすくなってきた', profile: `・歯医者が苦手${'あ'.repeat(200)}` };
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

  it('promises are in memory.db: an old plans.json goes in once and is renamed; new ones are kept with the rest', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'recall-'));
    mkdirSync(join(dataRoot, 'brain.memory'), { recursive: true });
    const at = Date.now() + 3_600_000;
    writeFileSync(join(dataRoot, 'brain.memory', 'plans.json'), JSON.stringify([{ what: 'ゲーム', with: 'owner', at, dayOnly: false, madeAt: Date.now() }]));
    const m = setup({ extraction: () => ({ events: [], facts: [], characterFacts: [], closed: [], skipped: [] }), dataRoot });
    await m.k.start();
    expect(m.memory().plans().map((p) => p.what)).toEqual(['ゲーム']);
    expect(existsSync(join(dataRoot, 'brain.memory', 'plans.json'))).toBe(false);
    expect(existsSync(join(dataRoot, 'brain.memory', 'plans.json.old'))).toBe(true);
    m.memory().addPlan({ what: '映画', with: 'owner', at: at + 3_600_000, dayOnly: false, madeAt: Date.now() });
    m.memory().addPlan({ what: '映画', with: 'owner', at: at + 3_600_000, dayOnly: false, madeAt: Date.now() }); // said twice: once
    expect(m.memory().store!.plans().map((p) => p.what)).toEqual(['ゲーム', '映画']);
    await m.k.stop();
  });

  it('a feeling that stays after a call: given with replies, fading by half a day at a time, and shown to the next look back', async () => {
    let answer: Record<string, unknown> = { change: 'cooler', strength: 1, reason: '言いすぎた', note: 'ちょっと気まずい', profile: '', linger: '言いすぎたかも。気まずい', lingerStrength: 0.8 };
    const m = setup({ extraction: () => ({ events: [], facts: [], characterFacts: [], closed: [], skipped: [] }), relation: () => answer });
    await m.k.start();
    const talk = async (a: string) => {
      await say(m, [
        ['owner', a],
        ['her', 'ふーん、そうなんだ。それで、どうしたの？'],
      ]);
      m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
      await vi.advanceTimersByTimeAsync(0);
    };
    await talk('きょうはちょっと疲れてて、あんまり話したくない気分なんだよね。ごめんね、また今度ゆっくり話そう。あとね、きょうは朝から雨がふっていて、駅まで歩くのがたいへんだったんだ');
    expect(m.logs().some((l) => l.includes('Stays with her: "言いすぎたかも。気まずい" (0.8)'))).toBe(true);
    expect((await m.sources[0]!('ねえ'))?.relation).toContain('\n- まだ残っている: 言いすぎたかも。気まずい\n');
    // a day later: 0.4, a little
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    const day = (await m.sources[0]!('ねえ'))?.relation ?? '';
    expect(day).toContain('\n- 少し残っている: 言いすぎたかも。気まずい\n');
    expect(day).not.toContain('まだ残っている');
    // the next look back is shown what is left, and replaces it (made up: nothing stays)
    answer = { change: 'closer', strength: 1, reason: '仲直りした', note: 'もう平気', profile: '', linger: '', lingerStrength: 0 };
    await talk('きのうはごめんね、疲れててそっけなかった。きょうは元気だから、いっぱい話そうよ。なにしてた？。あとね、きょうは朝から雨がふっていて、駅まで歩くのがたいへんだったんだ');
    const asked = m.asked.filter((r) => r.schemaName === 'relation_change').at(-1)!;
    expect(asked.messages[0]!.text).toContain('残っている気持ち: 言いすぎたかも。気まずい（少し）');
    expect((await m.sources[0]!('ねえ'))?.relation).not.toContain('残っている');
    await m.k.stop();
  });

  it('a feeling left fades away after about three days when strong', async () => {
    const m = setup({ extraction: () => ({ events: [], facts: [], characterFacts: [], closed: [], skipped: [] }), relation: () => ({ change: 'closer', strength: 2, reason: 'ほめられた', note: 'うれしい', profile: '', linger: 'ほめられたのがうれしい', lingerStrength: 1 }) });
    await m.k.start();
    await say(m, [
      ['owner', 'きょうの話し方、すごくよかったよ。ほんとに上手になったね、びっくりした。これからもよろしくね。あとね、きょうは朝から雨がふっていて、駅まで歩くのがたいへんだったんだ'],
      ['her', 'べ、べつにふつうだし。でもありがと'],
    ]);
    m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(48 * 3_600_000); // 0.25: a little
    expect((await m.sources[0]!('ねえ'))?.relation).toContain('- 少し残っている: ほめられたのがうれしい');
    await vi.advanceTimersByTimeAsync(24 * 3_600_000); // 0.125: gone
    expect((await m.sources[0]!('ねえ'))?.relation).not.toContain('残っている');
    await m.k.stop();
  }, 20_000); // slow on the Windows runner (over 5 s there)

  it('a secret: kept with who told it; to someone else it comes marked, with its words to stop at; to them, plainly', async () => {
    const m = setup({ extraction: () => ({ events: [event('歯医者', 1, 2, { secret: true, details: ['親知らず'] })], facts: [], characterFacts: [], closed: [], skipped: [] }) });
    await m.k.start();
    await say(m, [
      ['owner', '歯医者で親知らず抜いた、内緒ね'],
      ['her', 'わかった、言わない'],
    ]);
    m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
    await vi.advanceTimersByTimeAsync(0);
    expect(m.memory().store!.events().map((e) => [e.topic, e.secret_of])).toEqual([['歯医者', 'owner']]);
    const other = await m.sources[0]!('［たなか］歯医者の話ってなに？');
    expect(other?.memory).toContain('\n- 歯医者はユーザーの内緒。');
    expect(other?.secrets).toEqual(['歯医者', '親知らず']);
    const owner = await m.sources[0]!('歯医者の話ってなに？');
    expect(owner?.memory).not.toContain('の内緒。');
    expect(owner?.secrets).toBeUndefined();
    await m.k.stop();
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
    // nothing found; there is a diary now, so what it says still counts
    expect(none?.memory).toBe(
      '## 思い出した記録\nなし。この話に当たる記録は見つからなかった。\n- 記録が見つからなくても、日記に書いてあることは覚えていることとして話す。日付で聞かれた（昨日・おととい・〇曜日・〇月〇日・今週）なら、特に日記を見て答える。\n- 日記にも会話にも出てこないことは、覚えているように話さない。知らないと言う。',
    );
    expect(m.logs().some((l) => l === 'organized memory (0 into a story, 2 new stories, new kinds 歯医者, 料理, merged again: 歯医者, 料理)')).toBe(true);
    // a vague line: the recent memories' headings come too, so she can tell which (or ask)
    const vague = await m.sources[0]!('この前のどうなった');
    expect(vague?.memory).toMatch(/## 見出し\n- 11月24日 (歯医者|料理)\n- 11月24日 (歯医者|料理)$/);
    expect((await m.sources[0]!('きょうは雨'))?.memory).not.toContain('## 見出し');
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
    expect(p?.note).toBeUndefined();
    // greeting or called in: when they last talked
    expect((await m.proactive[0]!('arrive'))?.note).toBe('前に話したのはついさっき。');
    await vi.advanceTimersByTimeAsync(3 * 3_600_000);
    expect((await m.proactive[0]!('greet'))?.note).toBe('前に話したのは3時間前。');
    await m.k.stop();
  });

  it('with a reply: the diary, who she talks to and how close, her own opinions; topics for speaking first', async () => {
    const m = setup({
      extraction: () => ({
        events: [event('歯医者', 1, 2, { open: true, openNote: '来週また行く' })],
        facts: [],
        characterFacts: [{ key: '猫', short: '猫は世界の支配者', body: '', turn: 2 }],
        closed: [],
        skipped: [],
      }),
    });
    await m.k.start();
    await say(m, [
      ['owner', '歯医者いってきたんだよね、けっこう痛かったけど、ちゃんと最後までがまんしたよ。来週もまた行くんだ。そのあとは猫にごはんをあげて、ゆっくりするつもり'],
      ['her', 'えらいね。猫は世界の支配者だから、猫に聞いてみたら'],
    ]);
    const mem = m.memory();
    // before any call ended: she has not met them before
    expect((await m.sources[0]!('ねえ'))?.relation).toBe(
      '## 話し相手との関係（いまの段階: 様子見）\n- 話し相手は、この通話の相手（ユーザー）。\n- ' +
        'まだ打ち解けていない。人見知りで、少しよそよそしい（相手の名前をあまり呼ばない・自分の話を深くしない）。でも生意気さ・言い返し・自分の意見はふつうに出す。人格をけなす悪口や、相手の失敗を本気でばかにすることはまだしない。気づかいの決まり文句も言わない。相手のことを知ろうとして、ときどき質問する。' +
        '\n- この人とは、今回が初めての通話（前に話した記憶はない）。はじめましての相手として話す。\n- この段階の話し方は、性格の指示より優先する。',
    );
    m.k.bus.emit('brain.call-ended', { why: 'goodbye', reason: 'goodbye' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mem.store!.diary().map((d) => [d.day, d.text])).toEqual([['2026-11-24', 'ユーザーは歯医者に行った。']]);
    expect(mem.store!.relationship('owner')?.score).toBe(6);
    expect(mem.stageIndex()).toBe(0);
    const c = await m.sources[0]!('猫ってかわいいよね');
    expect(c?.diary).toContain('- 11月24日（火）・今日、前の通話: ユーザーは歯医者に行った。');
    expect(c?.relation).toContain('- わたしから見た関係: 話しやすくなってきた');
    // who they are in her eyes, at most 150 characters
    expect([...mem.store!.relationship('owner')!.profile]).toHaveLength(150);
    expect(c?.relation).toMatch(/\n- わたしから見た.*: ・歯医者が苦手あ+\n/);
    expect(c?.memory).toContain('## 前に自分が言ったこと（自分の意見・好み）\n- 猫: 猫は世界の支配者');
    // topics: the story going on, offered once
    expect(mem.topics()).toBe('## 話題の候補（自分から話すときや、話題を変えるときに使ってよい。全部は言わない）\n- 11月24日に話した、続いている話: 歯医者（来週また行く）');
    expect(mem.topics()).toBe('');
    await m.k.stop();
  });
});
