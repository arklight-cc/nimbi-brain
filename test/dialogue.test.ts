import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cutAfterSentences,
  HeaderReader,
  loadLang,
  loadPersona,
  parseHeaderBody,
  repeatNote,
  SentenceSplitter,
  speakable,
  textOf,
  type Header,
} from '../src/index.ts';

// Japanese fixtures: these tests check Japanese text handling, as in the old bot
const lang = loadLang(join('test', 'fixtures', 'lang-ja'));
const persona = loadPersona(join('test', 'fixtures', 'persona-ja'));
const vocab = persona.header;

const split = (chunks: string[], min = 15, firstClause = 0) => {
  const s = new SentenceSplitter(lang, min, firstClause);
  return [...chunks.flatMap((c) => s.push(c)), ...s.flush()];
};

const read = (chunks: string[]) => {
  const r = new HeaderReader(vocab);
  let header: Header | null = null;
  let text = '';
  for (const c of chunks) {
    const x = r.push(c);
    header ??= x.header;
    text += x.text;
  }
  const e = r.end();
  header ??= e.header;
  return { header, text: text + e.text };
};

describe('loading a persona and a language pack', () => {
  it('reads the values and the instruction texts', () => {
    expect(persona.header.moods).toContain('smug');
    expect(textOf(persona, 'traits')).toBe('- 明るい。\n- からかう。');
    expect(() => textOf(persona, 'nope')).toThrow('the persona has no texts.nope');
    expect(lang.code).toBe('ja');
  });

  it('says which field is wrong', () => {
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    const good = JSON.parse(readFileSync(join('test', 'fixtures', 'persona-ja', 'persona.json'), 'utf8')) as { header: Record<string, unknown>; texts: Record<string, string> };
    writeFileSync(join(dir, 'persona.json'), JSON.stringify({ ...good, header: { ...good.header, defaultMove: 'wave' } }));
    expect(() => loadPersona(dir)).toThrow('persona.header.defaultMove: is not one of header.moves');
    writeFileSync(join(dir, 'persona.json'), '{ "lang": ');
    expect(() => loadPersona(dir)).toThrow('is not valid JSON');
    expect(() => loadLang(dir)).toThrow('no language pack');
    // a key in the wrong table (TOML puts keys after [sentences] inside it) is an error, not silently ignored
    writeFileSync(join(dir, 'lang.toml'), 'code = "ja"\n[sentences]\nend = "。"\nstops = "。"\nphrase = "。"\nspeakable = []\n');
    expect(() => loadLang(dir)).toThrow('lang.sentences');
    // a Windows checkout may turn line endings into CRLF; the texts must not change
    writeFileSync(join(dir, 'persona.json'), JSON.stringify({ ...good, texts: { ...good.texts, traits: '- 明るい。\r\n- からかう。\r\n' } }));
    expect(textOf(loadPersona(dir), 'traits')).toBe('- 明るい。\n- からかう。');
  });
});

describe('sentence splitting', () => {
  it('cuts at full stops and exclamations; the first sentence goes out at once however short', () => {
    expect(split(['え、', 'なに？', 'それってもしかして、わたしのことを言ってるのかな。', 'ふーん。'])).toEqual([
      'え、なに？',
      'それってもしかして、わたしのことを言ってるのかな。',
      'ふーん。',
    ]);
  });

  it('joins short sentences after the first to the next one', () => {
    expect(split(['はあ？', 'うそ。', 'ぜったい私のほうが先に気づいてたし、ほんとだよ。'])).toEqual([
      'はあ？',
      'うそ。ぜったい私のほうが先に気づいてたし、ほんとだよ。',
    ]);
  });

  it('treats runs like "！？" and "……" as one end and does not cut inside them', () => {
    const s = new SentenceSplitter(lang, 0);
    expect(s.push('えっ！')).toEqual([]); // a "？" may still follow
    expect(s.push('？ ほんとに')).toEqual(['えっ！？']);
    expect(s.push('……')).toEqual([]);
    expect(s.flush()).toEqual(['ほんとに……']);
  });

  it('drops what cannot be read aloud', () => {
    expect(speakable('**やったー**！😆 (小声で) 勝ったwww', lang)).toBe('やったー！ 勝った');
    expect(speakable('なにそれw', lang)).toBe('なにそれ');
    expect(speakable('悲劇。\n絵文字: 😢', lang)).toBe('悲劇。');
    expect(speakable('その絵文字かわいい', lang)).toBe('その絵文字かわいい');
    expect(speakable('why?', lang)).toBe('why？');
  });

  it('reads the first clause early when it is long enough', () => {
    expect(split(['ちょっと待って', '、それ本当なの？', ' 信じられないんだけど、ほんとに。'], 15, 4)).toEqual([
      'ちょっと待って、',
      'それ本当なの？',
      '信じられないんだけど、ほんとに。',
    ]);
  });

  it('does not cut at a short clause like "あ、" but looks at the next one', () => {
    expect(split(['あ、やっと来た、遅いよ。'], 15, 4)).toEqual(['あ、やっと来た、', '遅いよ。']);
    expect(split(['あ、やっと来た。遅いよほんとにもう。'], 15, 4)).toEqual(['あ、やっと来た。', '遅いよほんとにもう。']);
  });

  it('cuts at a clause only in the first sentence', () => {
    expect(split(['ねえ。', 'わたしさ、きのうね、すごい夢を見たんだよ。'], 15, 4)).toEqual(['ねえ。', 'わたしさ、きのうね、すごい夢を見たんだよ。']);
  });
});

describe('the reply header', () => {
  it('reads a header that arrives in pieces and keeps it out of the speech', () => {
    const { header, text } = read(['⟦mo', 've=tease; mo', 'od=smug⟧\n', 'え、またそれ？']);
    expect(header).toMatchObject({ move: 'tease', mood: 'smug', found: true });
    expect(text).toBe('え、またそれ？');
  });

  it('passes the text as speech when the header was forgotten', () => {
    const { header, text } = read(['えー', '、なにそれ']);
    expect(header).toMatchObject({ move: 'react', found: false });
    expect(text).toBe('えー、なにそれ');
  });

  it('copes with square brackets and unknown values', () => {
    expect(read(['[move=spar, mood=wild]\nふん。']).header).toMatchObject({ move: 'spar', mood: 'neutral', found: true });
    expect(read(['⟦move=celebrate; mood=happy⟧']).header).toMatchObject({ move: 'celebrate', found: true });
  });

  it('lets nothing through as speech before the header is read', () => {
    expect(new HeaderReader(vocab).push('⟦move=te')).toEqual({ header: null, text: '' });
  });

  it('reads the short form, the wait and the act', () => {
    expect(read(['⟦tease smug⟧\nへえ。'])).toMatchObject({ header: { move: 'tease', mood: 'smug', found: true }, text: 'へえ。' });
    expect(parseHeaderBody('tease smug long', vocab)).toMatchObject({ move: 'tease', mood: 'smug', wait: 'long' });
    expect(parseHeaderBody('move=react; mood=happy; wait=none', vocab).wait).toBe('none');
    expect(parseHeaderBody('react neutral', vocab).wait).toBeUndefined();
    expect(parseHeaderBody('react happy short bye', vocab)).toMatchObject({ wait: 'short', act: 'bye' });
    expect(parseHeaderBody('join react neutral', vocab).act).toBe('join');
    expect(parseHeaderBody('react 😏 neutral', vocab).emoji).toBe('😏');
  });

  it('only knows the words the persona lists (adding a mood is a persona change)', () => {
    expect(parseHeaderBody('react sulky', vocab).mood).toBe('neutral');
    expect(parseHeaderBody('react sulky', { ...vocab, moods: [...vocab.moods, 'sulky'] }).mood).toBe('sulky');
  });

  it('drops a leaked thinking marker (seen with Gemma 4) and <think> blocks', () => {
    expect(read(['thou', 'ght\nthought\n\n', 'あ、今認めた！']).text).toBe('あ、今認めた！');
    expect(read(['thought\n⟦move=tease; mood=smug⟧\nへえ。'])).toMatchObject({ header: { move: 'tease', found: true }, text: 'へえ。' });
    expect(read(['<think>考え', '中</think>\nうん。']).text).toBe('うん。');
    expect(read(['three']).text).toBe('three');
  });
});

describe('repeated phrases', () => {
  it('names habits, openings and long strings used in two or more recent replies', () => {
    const n = repeatNote(
      [
        'えー、もしかして寝坊したの？カレー食べたい気分だよね、異論は認めないから。',
        'えー、それとも疲れてる？',
        'もしかして、わたしに会いたかった？カレー食べたい気分だよね。',
      ],
      persona,
      lang,
    );
    expect(n).toContain('「もしかして」');
    expect(n).toContain('「えー」で始める');
    expect(n).toContain('カレー食べたい気分だよね');
    expect(n).not.toContain('「それとも」'); // once only: not named
  });

  it('a five-character string counts only when it starts a clause in both', () => {
    expect(repeatNote(['え、まだそんな時間なのに？', 'まだそんなに早い時間なの？'], persona, lang)).toContain('「まだそんな」');
    expect(repeatNote(['それって本当に怪しいんだけど。', '暇なら話しかけてくれていいんだけど。'], persona, lang)).toBe('');
  });

  it('is empty without repeats, and does not count stage notes', () => {
    expect(repeatNote(['きょうは暑いね。', 'うん、アイス食べたい。'], persona, lang)).toBe('');
    expect(repeatNote(['（黙って聞いた）', '（黙って聞いた）'], persona, lang)).toBe('');
    expect(repeatNote(['もしかして？'], persona, lang)).toBe('');
  });

  it('uses the same phrase marks as the old bot (、。！？!?…, not ，)', () => {
    // "えー，" is not an opening: "，" is not a phrase mark
    expect(repeatNote(['えー，そうなの？', 'えー，ほんとに？'], persona, lang)).not.toContain('で始める');
    expect(repeatNote(['えー、そうなの？', 'えー、ほんとに？'], persona, lang)).toContain('「えー」で始める');
  });

  it('cuts after a number of sentences, keeping closing brackets', () => {
    expect(cutAfterSentences('あ。い？う！え。', 3, lang)).toEqual({ text: 'あ。い？う！', ends: 3, full: true });
    expect(cutAfterSentences('「ほんと？」って言った。', 1, lang)).toEqual({ text: '「ほんと？」', ends: 1, full: true });
    expect(cutAfterSentences('まだ途中', 2, lang)).toEqual({ text: 'まだ途中', ends: 0, full: false });
  });
});
