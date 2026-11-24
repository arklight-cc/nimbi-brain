import { join } from 'node:path';
import type { LlmProvider, LlmRequest } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { describeNow, Dialogue, loadLang, loadPersona, mentionsTime, personaPrompt, personaTraits, secretAt, speakers, type DialogueSettings, type ReplyEvent } from '../src/index.ts';

// Japanese fixtures, written for these tests (the real persona and pack are compared with the old bot separately)
const lang = loadLang(join('test', 'fixtures', 'lang-ja'));
const persona = loadPersona(join('test', 'fixtures', 'persona-ja'));
const base: DialogueSettings = {
  name: 'テスト', userName: '', extraPrompt: '', through: false, proactive: false,
  maxOutputTokens: 200, minSentenceChars: 0, splitFirstClause: false, minClauseChars: 3, maxSentences: 0,
  historyChars: 2500, historyDropChars: 0,
};

/** A fake model that returns a fixed text a few characters at a time. */
function fakeLlm(reply: string, seen: LlmRequest[] = []): LlmProvider {
  return {
    name: 'fake',
    async *stream(req) {
      seen.push(req);
      for (let i = 0; i < reply.length; i += 3) {
        if (req.signal?.aborted) return;
        yield reply.slice(i, i + 3);
      }
    },
    json: async () => ({}) as never,
    listModels: async () => [],
  };
}
const dialogue = (llm: LlmProvider, s: Partial<DialogueSettings> = {}) => new Dialogue(llm, { persona, lang, settings: { ...base, ...s } });
const drain = async (it: AsyncIterable<ReplyEvent>) => {
  const ev: ReplyEvent[] = [];
  for await (const e of it) ev.push(e);
  return ev;
};

describe('the persona prompt', () => {
  it('fills the name, the traits and the header words (who she talks to is in the closeness block)', () => {
    const p = personaPrompt(persona, { ...base, userName: 'ぬし' });
    expect(p).toContain('テスト用のキャラ。名前は「テスト」。');
    expect(p).not.toContain('ぬし');
    expect(p).toContain('- 明るい。');
    expect(p).toContain('move: react（ふつう） tease（からかう） spar（） deflate（） celebrate（）');
    expect(p).toContain('mood: neutral smug happy');
    expect(personaPrompt(persona, { ...base, name: '' })).toContain('名前はまだない。');
  });

  it('adds staying quiet, speaking first and the owner\'s additions only when on', () => {
    expect(personaPrompt(persona, base)).not.toContain('## 黙るとき');
    expect(personaPrompt(persona, { ...base, through: true })).toContain('\n\n## 黙るとき');
    expect(personaPrompt(persona, base, { proactive: true })).toContain('\n\n## 自分から話す');
    expect(personaPrompt(persona, { ...base, extraPrompt: '語尾に「のだ」' })).toContain('\n\n## 追加\n語尾に「のだ」');
    expect(personaTraits(persona, { extraPrompt: '' })).toBe('## 性格\n- 明るい。\n- からかう。');
  });
});

describe('the conversation', () => {
  it('streams the header and the sentences, then the whole', async () => {
    const ev = await drain(dialogue(fakeLlm('⟦move=tease; mood=smug⟧\nえ、またそれ？ ほんと飽きないよね。')).reply('またゲームしよ'));
    expect(ev[0]).toMatchObject({ type: 'header', header: { move: 'tease', mood: 'smug' } });
    expect(ev.filter((e) => e.type === 'sentence').map((e) => (e as { text: string }).text)).toEqual(['え、またそれ？', 'ほんと飽きないよね。']);
    expect(ev.at(-1)?.type).toBe('done');
  });

  it('a secret about to slip out: cut before it, she catches herself, and says no more', async () => {
    const ev = await drain(dialogue(fakeLlm('⟦react neutral⟧\nそういえばね。たなかが転職するんだって。びっくりだよね。')).reply('なんかあった？', { context: { secrets: ['転職'] } }));
    const said = ev.filter((e) => e.type === 'sentence').map((e) => (e as { text: string }).text);
    expect(said).toEqual(['そういえばね。', 'たなかが……あ、内緒だった。']);
    // she is told with the next reply, once
    const seen: LlmRequest[] = [];
    const d = dialogue(fakeLlm('⟦react neutral⟧\nたなかが転職するんだって。', seen));
    await drain(d.reply('なんかあった？', { context: { secrets: ['転職'] } }));
    await drain(d.reply('え？'));
    await drain(d.reply('ふーん'));
    expect(seen[1]!.messages.at(-1)!.text).toContain('転職で止められた。');
    expect(seen[2]!.messages.at(-1)!.text).not.toContain('止められた');
    expect(secretAt('ねえ転職と引っ越し', ['引っ越し', '転職'])).toBe(2);
    expect(secretAt('なにもない', ['転職'])).toBe(-1);
  });

  it('notes who is talking only when someone other than the owner spoke', async () => {
    const seen: LlmRequest[] = [];
    const d = dialogue(fakeLlm('⟦react neutral⟧\nうん。', seen), { userName: 'ぬし' });
    await drain(d.reply('こんにちは'));
    expect(seen[0]!.messages.at(-1)!.text).toBe('こんにちは\n\n（補足）');
    d.record({ user: 'こんにちは', assistant: 'やっほー', cut: false });
    const sp = speakers(lang);
    await drain(d.reply(sp.line('Claude', 'わたしの好きな季節、覚えてる？')));
    const last = seen[1]!.messages.at(-1)!.text;
    expect(last).toContain('［Claude］わたしの好きな季節、覚えてる？');
    expect(last).toContain('（［名前］はその人、ほかはぬし。いまは「Claude」。ぬしではない。補足）');
    expect(sp.strip('［Claude］秋が好き\nうん')).toBe('秋が好き\nうん');
    expect(sp.of('［Claude］秋')).toBe('Claude');
  });

  it('keeps staying silent in the conversation, and the header and cut-offs of past replies', async () => {
    const seen: LlmRequest[] = [];
    const d = dialogue(fakeLlm('⟦react neutral⟧\nうん。', seen));
    d.record({ user: 'えーっと、鍵どこやったっけ……', assistant: '', cut: false, header: { move: 'silent', mood: 'neutral', found: true } });
    d.record({ user: 'こんにちは', assistant: 'やっほー', cut: false, header: { move: 'react', mood: 'happy', found: true, wait: 'short' } });
    d.record({ user: '聞いて', assistant: '', cut: true });
    await drain(d.reply('あのさ'));
    const m = seen[0]!.messages;
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user']);
    expect(m[1]!.text).toBe('⟦silent neutral⟧\n（黙って聞いた）');
    expect(m[3]!.text).toBe('⟦react happy short⟧\nやっほー');
    expect(m[5]!.text).toBe('⟦react neutral⟧\n（何か言いかけた）――（遮られた）');
    expect(seen[0]!.system[0]).toMatchObject({ stable: true });
  });

  it('forgets the oldest messages over the limit, and starts with the other person', () => {
    const d = dialogue(fakeLlm(''), { historyChars: 10 });
    for (const u of ['111', '222', '333']) d.record({ user: u, assistant: 'aa', cut: false });
    // 15 characters: drop until 10 or fewer, and drop her line left first
    expect(d.lines.map((l) => l.text)).toEqual(['222', 'aa', '333', 'aa']);
    expect(d.historySize).toBe(10);
  });

  it('drops a set amount at once, so the start stays the same until the next drop', () => {
    const d = dialogue(fakeLlm(''), { historyChars: 20, historyDropChars: 10 });
    for (const u of ['11111', '22222', '33333', '44444', '55555']) d.record({ user: u, assistant: '', cut: false });
    expect(d.lines.map((l) => l.text)).toEqual(['33333', '44444', '55555']);
    d.record({ user: '66666', assistant: '', cut: false });
    expect(d.lines[0]!.text).toBe('33333');
  });

  it('joins follow-ups by the same side, and puts silence first when she spoke first', async () => {
    const seen: LlmRequest[] = [];
    const d = dialogue(fakeLlm('⟦react neutral⟧\nうん。', seen));
    d.push({ role: 'assistant', text: 'ねえ、起きてる？', cut: false, header: { move: 'tease', mood: 'smug', found: true } });
    d.push({ role: 'assistant', text: 'おーい', cut: false });
    d.record({ user: 'いま起きた', assistant: '', cut: false });
    await drain(d.reply('おはよ'));
    const m = seen[0]!.messages;
    expect(m.map((x) => x.text).slice(0, 2)).toEqual(['（無言）', '⟦tease smug⟧\nねえ、起きてる？\nおーい']);
    expect(m[2]!.text.startsWith('いま起きた\nおはよ\n\n（')).toBe(true); // "おはよ" is a time word, so the time is noted too
  });

  it('notes the time only when it matters, and whose turn it is when she speaks first', async () => {
    const seen: LlmRequest[] = [];
    const d = new Dialogue(fakeLlm('⟦react neutral⟧\nうん。', seen), { persona, lang, settings: base, now: () => new Date(2026, 10, 14, 2, 38) });
    await drain(d.reply('明日は早いんだ'));
    await drain(d.reply('', { proactive: 'greet' }));
    expect(seen[0]!.messages.at(-1)!.text).toBe('明日は早いんだ\n\n（いまは11月14日（土）2時38分。補足）');
    expect(seen[1]!.messages.at(-1)!.text).toContain('（いまは11月14日（土）2時38分。あいさつする番。補足）');
    expect(mentionsTime('パン食べた', lang)).toBe(false);
    expect(describeNow(new Date(2026, 10, 16, 21, 5), lang)).toBe('11月16日（月）21時05分');
  });

  it('takes join or bye written at the end of the speech as the header\'s act', async () => {
    const ev = await drain(dialogue(fakeLlm('⟦react happy⟧\nおやすみ。bye')).reply('寝るね'));
    expect(ev.filter((e) => e.type === 'sentence').map((e) => (e as { text: string }).text)).toEqual(['おやすみ。']);
    expect(ev.filter((e) => e.type === 'header').at(-1)).toMatchObject({ header: { act: 'bye' } });
  });

  it('stops at the sentence limit', async () => {
    const ev = await drain(dialogue(fakeLlm('⟦react neutral⟧\nひとつめ。ふたつめ。みっつめ。'), { maxSentences: 2 }).reply('x'));
    expect(ev.filter((e) => e.type === 'sentence').map((e) => (e as { text: string }).text).join('')).toBe('ひとつめ。ふたつめ。');
  });

  it('ends quietly when stopped', async () => {
    const ac = new AbortController();
    const ev: ReplyEvent[] = [];
    for await (const e of dialogue(fakeLlm('⟦move=react; mood=neutral⟧\n' + 'あ'.repeat(300) + '。')).reply('x', { signal: ac.signal })) {
      ev.push(e);
      if (e.type === 'header') ac.abort();
    }
    expect(ev.some((e) => e.type === 'done')).toBe(false);
  });

  it('warms up with the same persona prompt and the persona\'s warm-up message', async () => {
    const seen: LlmRequest[] = [];
    const d = dialogue(fakeLlm('x', seen));
    await d.warmup();
    expect(seen[0]).toMatchObject({ maxOutputTokens: 1, messages: [{ role: 'user', text: '（確認）' }] });
  });
});
