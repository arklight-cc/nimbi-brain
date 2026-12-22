import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmRequest, type NimbiModule, type TextPlace } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialogue, loadLang, loadPersona, MemoryModule, PersonaModule, moreChance, readMs, TextTalkModule, typicalDelay, typingMs, windDownChance } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const persona = loadPersona(join(fixtures, 'persona-ja'));
const lang = loadLang(join(fixtures, 'lang-ja'));
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });
const DM: TextPlace = { kind: 'dm' };
const OWNER = { id: 'owner', name: 'あなた', owner: true };
const CH: TextPlace = { kind: 'channel', channelId: 'ch1', name: 'general' };

function setup(replies: Record<string, string>, o: { score?: string; random?: number; config?: Record<string, unknown>; noText?: boolean; sleep?: { asleep: boolean }; memory?: unknown } = {}) {
  const seen: LlmRequest[] = [];
  const llm = {
    name: 'fake',
    async *stream(req: LlmRequest) {
      seen.push(req);
      if (req.system[0]!.text.startsWith('もう1通')) {
        yield o.score ?? '100';
        return;
      }
      const last = req.messages.at(-1)?.text ?? '';
      const key = Object.keys(replies).find((k) => last.includes(k));
      const r = key ? replies[key]! : '⟦react neutral⟧\nふーん。';
      for (let i = 0; i < r.length; i += 3) yield r.slice(i, i + 3);
    },
    json: async () => ({}) as never,
    listModels: async () => [],
  };
  const settings = { name: '', userName: '', extraPrompt: '', through: true, proactive: true, maxOutputTokens: 200, minSentenceChars: 0, splitFirstClause: false, minClauseChars: 3, maxSentences: 0, historyChars: 2500, historyDropChars: 0 };
  const make = () => new Dialogue(llm, { persona, lang, settings, models: { person: (w) => (who.push(w), null) }, now: () => new Date(2026, 10, 24, 22, 0) });
  /** Whose model each reply asked for. */
  const who: string[] = [];
  const dialogue = make();
  /** The other conversations made (a DM with someone else, a channel), in order. */
  const others: Dialogue[] = [];
  const s = { sent: [] as string[], typing: 0, reacted: [] as string[], chats: [] as string[], joins: [] as string[], channel: null as string | null, owner: null as string | null, usual: null as { channelId: string; name: string } | null, calls: [] as { channelId: string; name: string; people: { id: string; name: string; owner: boolean }[] }[] };
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, text: o.config ?? {} }, dataRoot: mkdtempSync(join(tmpdir(), 'text-')) });
  k.add(
    new PersonaModule(),
    new TextTalkModule({ random: () => o.random ?? 0.5 }),
    provider('talk', {
      dialogue,
      newDialogue: () => {
        const d = make();
        others.push(d);
        return d;
      },
      get lines() {
        return dialogue.lines.map((u) => ({ role: u.role, text: u.text }));
      },
      textContext: async () => undefined,
      proactiveContext: async () => ({ note: '（先に話す）' }),
      chat: (t: string) => s.chats.push(t),
    }),
    provider('llm', { forRole: () => llm }),
    ...(o.noText
      ? []
      : [
          provider('text', {
            maxLength: 1900,
            send: async (p: TextPlace, t: string) => void s.sent.push(`${p.kind === 'dm' ? 'DM' : p.name}: ${t}`),
            typing: async () => void s.typing++,
            react: async (id: string, _p: TextPlace, e: string) => void s.reacted.push(`${id} ${e}`),
          }),
        ]),
    provider('voice', { get channelId() { return s.channel; }, ownerChannel: () => s.owner, calls: () => s.calls }),
    provider('presence', {
      joinOwner: async (why: string) => (s.joins.push(why), s.owner !== null || s.usual !== null),
      joinCall: async (ch: string, _why: string, o: { dropIn?: boolean } = {}) => (s.joins.push(`${ch}${o.dropIn ? ' (on her own)' : ''}`), true),
      usualPlace: () => s.usual,
      leave: () => {},
    }),
    ...(o.memory ? [provider('memory', o.memory)] : []),
    ...(o.sleep ? [provider('sleep', { get asleep() { return o.sleep!.asleep; }, state: 'asleep', energy: () => 0, called: () => false })] : []),
  );
  const msg = (text: string, place: TextPlace = DM, mentioned = false, id = 'm1', from = OWNER) => k.bus.emit('text.message', { id, place, text, mentioned, from });
  return { k, s, seen, msg, dialogue, others, who };
}

describe('talking in text', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks for the model of whom she answers; several people in a channel at once are others', async () => {
    const t = setup({});
    await t.k.start();
    const mio = { id: 'u2', name: 'みお', owner: false };
    t.msg('やあ', DM, false, 'm1', mio);
    t.msg('ねえ', CH, true, 'm2', mio);
    t.msg('わたしも', CH, true, 'm3', { id: 'u3', name: 'そら', owner: false });
    t.msg('ゲームしてた');
    await vi.advanceTimersByTimeAsync(0);
    expect(t.who).toContain('u2');
    expect(t.who).toContain('others');
    expect(t.who).toContain('owner');
    expect(t.who).not.toContain('u3');
    await t.k.stop();
  });

  it('reads, shows typing for as long as typing takes, then sends; and records it', async () => {
    const t = setup({ ゲーム: '⟦tease smug⟧\nまたゲーム？' });
    await t.k.start();
    t.msg('ゲームしてた');
    await vi.advanceTimersByTimeAsync(readMs(() => 0.5) - 10);
    expect(t.s.typing).toBe(0);
    await vi.advanceTimersByTimeAsync(20);
    expect(t.s.typing).toBe(1);
    expect(t.s.sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(typingMs('またゲーム？', () => 0.5));
    expect(t.s.sent).toEqual(['DM: またゲーム？']);
    expect(t.seen[0]!.messages.at(-1)!.text).toContain('DM で話している。絵文字を付けられる。');
    expect(t.dialogue.lines.map((l) => l.text)).toEqual(['ゲームしてた', 'またゲーム？']);
    await t.k.stop();
  });

  it('after a goodbye one more comes less often (half the chance)', async () => {
    // the test persona's chance is 1.2% for the second message, 0.6% for the third; dice of 0.004:
    // after a goodbye (0.6%, then 0.3%) one more; otherwise (1.2%, 0.6%, then 0.3%) two more
    const replies = { おやすみ: '⟦react neutral⟧\nおやすみー。', ゲーム: '⟦react neutral⟧\nまたゲーム？', もう1通: '⟦react neutral⟧\n明日も来てよね。' };
    const t = setup(replies, { random: 0.004, config: { follow: false } });
    await t.k.start();
    t.msg('じゃあおやすみ');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.s.sent).toEqual(['DM: おやすみー。', 'DM: 明日も来てよね。']);
    t.s.sent.length = 0;
    t.msg('ゲームしてた');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.s.sent).toEqual(['DM: またゲーム？', 'DM: 明日も来てよね。', 'DM: 明日も来てよね。']);
    await t.k.stop();
  });

  it('one more message, made anew, and another, until the dice or max say stop; each recorded', async () => {
    // the test persona's chance is about 1% and halves each time; dice of 0.001 say yes until max (4 in a row)
    const t = setup({ ゲーム: '⟦tease smug⟧\nまたゲーム？', もう1通: '⟦react neutral⟧\nほんと好きだね。' }, { random: 0.001, config: { follow: false } });
    await t.k.start();
    t.msg('ゲームしてた');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.s.sent).toEqual(['DM: またゲーム？', 'DM: ほんと好きだね。', 'DM: ほんと好きだね。', 'DM: ほんと好きだね。']);
    expect(t.seen.at(-1)!.messages.at(-1)!.text).toContain('もう1通打つ番。');
    expect(t.dialogue.lines.map((l) => [l.role, l.text])).toEqual([
      ['user', 'ゲームしてた'],
      ['assistant', 'またゲーム？'],
      ['assistant', 'ほんと好きだね。'],
      ['assistant', 'ほんと好きだね。'],
      ['assistant', 'ほんと好きだね。'],
    ]);
    await t.k.stop();
  });

  it('a message from the owner ends the burst, and is answered', async () => {
    const t = setup({ ゲーム: '⟦tease smug⟧\nまたゲーム？', もう1通: '⟦react neutral⟧\nほんと好きだね。それでさ、きょうは何時間やってたの？', 寝る: '⟦react neutral⟧\nおやすみ。' }, { random: 0.001, config: { follow: false } });
    await t.k.start();
    t.msg('ゲームしてた');
    await vi.advanceTimersByTimeAsync(readMs(() => 0.001) + typingMs('またゲーム？', () => 0.001) + 100);
    expect(t.s.sent).toEqual(['DM: またゲーム？']);
    t.msg('もう寝る'); // while she types the next one
    await vi.advanceTimersByTimeAsync(60_000);
    // the burst stopped; her answer comes next (and a burst after it, as these dice allow)
    expect(t.s.sent.slice(0, 2)).toEqual(['DM: またゲーム？', 'DM: おやすみ。']);
    await t.k.stop();
  });

  it('a second message while she types is answered together with the first', async () => {
    const t = setup({}, { config: { follow: false } });
    await t.k.start();
    t.msg('ねえ');
    await vi.advanceTimersByTimeAsync(2000);
    t.msg('きいてる？');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toEqual(['DM: ふーん。']);
    expect(t.dialogue.lines[0]!.text).toBe('ねえ\nきいてる？');
    await t.k.stop();
  });

  it('reacts with the emoji in the header', async () => {
    const t = setup({ 見て: '⟦react happy 😆⟧\nすごい！' });
    await t.k.start();
    t.msg('これ見て', DM, false, 'm9');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.reacted).toEqual(['m9 😆']);
    await t.k.stop();
  });

  it('in a channel: answers a mention, then the owner there for a while', async () => {
    const t = setup({}, { config: { channelWindowMinutes: 5, follow: false } });
    await t.k.start();
    t.msg('ひとりごと', CH);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toEqual([]);
    t.msg('', CH, true);
    await vi.advanceTimersByTimeAsync(20_000);
    // a channel is a conversation of its own
    expect(t.dialogue.lines).toEqual([]);
    expect(t.others[0]!.lines[0]!.text).toBe('（呼ばれた）');
    expect(t.seen[0]!.messages.at(-1)!.text).toContain('#general で話している。');
    t.msg('それでさ', CH);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toEqual(['general: ふーん。', 'general: ふーん。']);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    t.msg('まだいる？', CH);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toHaveLength(2);
    await t.k.stop();
  });

  it('when the owner is in her call, a DM is answered aloud', async () => {
    const t = setup({});
    t.s.channel = 'c1';
    t.s.owner = 'c1';
    await t.k.start();
    t.msg('聞こえる？');
    expect(t.s.chats).toEqual(['聞こえる？']);
    await t.k.stop();
  });

  it('an invitation: the note says whether the owner is in a call; join in the header makes her join', async () => {
    const t = setup({ 通話: '⟦react happy join⟧\nいいよ、いく！' });
    t.s.owner = 'c1';
    await t.k.start();
    t.msg('通話しよ');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.seen[0]!.messages.at(-1)!.text).toContain('誘われているなら join。');
    expect(t.s.joins).toEqual(['called in DM']);
    await t.k.stop();
  });

  it('one more message when the owner stops answering, then no more', async () => {
    const t = setup({ ねむ: '⟦react neutral short⟧\nわたしも。', 先に話す: '⟦react neutral⟧\nもう寝た？' }, { score: '100' });
    await t.k.start();
    t.msg('ねむい');
    await vi.advanceTimersByTimeAsync(5000); // read 1.4 s, typed 1.7 s
    expect(t.s.sent).toEqual(['DM: わたしも。']);
    await vi.advanceTimersByTimeAsync(30_000); // short = 10 s (friends: x1; no jitter at 0.5)
    expect(t.s.sent).toEqual(['DM: わたしも。', 'DM: もう寝た？']);
    const judge = t.seen.find((r) => r.system[0]!.text.startsWith('もう1通'))!;
    expect(judge.messages[0]!.text).toBe('相手: ねむい\nわたし: わたしも。\n（10秒返事がない。）');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.s.sent).toHaveLength(2);
    await t.k.stop();
  });

  it('a low score: no second message, and the typing owner restarts the wait', async () => {
    const t = setup({ ねむ: '⟦react neutral short⟧\nわたしも。' }, { score: '10' });
    await t.k.start();
    t.msg('ねむい');
    await vi.advanceTimersByTimeAsync(13_000); // sent at about 3.1 s; the wait ends at about 13.1 s
    t.k.bus.emit('text.typing', { place: DM, from: OWNER });
    await vi.advanceTimersByTimeAsync(9000);
    expect(t.seen.filter((r) => r.system[0]!.text.startsWith('もう1通'))).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.seen.filter((r) => r.system[0]!.text.startsWith('もう1通'))).toHaveLength(1);
    expect(t.s.sent).toEqual(['DM: わたしも。']);
    await t.k.stop();
  });

  it('keeps both messages in the log; the conversation lines carry their numbers', async () => {
    const t = setup({}, { config: { follow: false } });
    t.k.add(new MemoryModule());
    await t.k.start();
    t.msg('ねえ');
    await vi.advanceTimersByTimeAsync(2000);
    t.msg('きいてる？');
    await vi.advanceTimersByTimeAsync(20_000);
    const log = t.k.services.get('memory').log!;
    expect(log.turns(log.sessionId!).map((r) => [r.id, r.role, r.text])).toEqual([
      [1, 'user', 'ねえ'],
      [2, 'user', 'きいてる？'],
      [3, 'assistant', 'ふーん。'],
    ]);
    expect(t.dialogue.lines.map((l) => l.id)).toEqual([1, 3]);
    await t.k.stop();
  });

  it('pace helpers', () => {
    expect(typicalDelay([])).toBeNull();
    expect(typicalDelay([30, 10, 20])).toBe(20);
    expect(typingMs('あ'.repeat(200), () => 0)).toBe(15_000);
  });
});

describe('the dm command', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts without a text driver (no Discord): the dm command still answers, in the log', async () => {
    const m = setup({}, { noText: true });
    await m.k.start();
    expect(m.k.logs.recent().some((r) => r.msg === 'text: no text driver, so only the dm command (her answers are logged)')).toBe(true);
    expect(await m.k.commands.exec('dm ねえ', { permissions: new Set(['talk']) }, { out: () => {}, err: () => {} })).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(m.dialogue.lines.map((l) => l.text)).toEqual(['ねえ', 'ふーん。']);
    await m.k.stop();
  });

  it('makes up a DM from the owner: answered and logged, nothing typed, reacted or sent', async () => {
    const m = setup({ やあ: '⟦react happy 🙂⟧\nやっほー。' });
    await m.k.start();
    const io = { out: () => {}, err: () => {} };
    expect(await m.k.commands.exec('dm やあ', { permissions: new Set(['talk']) }, io)).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(m.s.sent).toEqual([]);
    expect(m.s.typing).toBe(0);
    expect(m.s.reacted).toEqual([]);
    expect(m.dialogue.lines.map((l) => l.text)).toEqual(['やあ', 'やっほー。']);
    expect(m.seen[0]!.messages.at(-1)!.text).not.toContain('絵文字を付けられる。');
    expect(m.k.logs.recent().some((r) => r.msg.startsWith('her (DM') && r.msg.endsWith('"やっほー。"'))).toBe(true);
    await m.k.stop();
  });
});

describe('talking with others', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const TANAKA = { id: 'u2', name: 'たなか', owner: false };

  it('a DM from someone else: its own conversation, their name marked, the answer sent to them', async () => {
    const t = setup({}, { config: { follow: false } });
    await t.k.start();
    t.msg('やっほー', { kind: 'dm', userId: 'u2' }, false, 'm2', TANAKA);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toEqual(['DM: ふーん。']);
    expect(t.dialogue.lines).toEqual([]);
    expect(t.others[0]!.lines.map((l) => l.text)).toEqual(['［たなか］やっほー', 'ふーん。']);
    await t.k.stop();
  });

  it('asks someone whether she may join their call; their yes joins it, and she came on her own', async () => {
    const t = setup({ 入っていいか聞く番: '⟦react happy⟧\nねえ、ざつだん入っていい？', いいよ: '⟦react happy join⟧\nやった、行く！' }, { config: { follow: false } });
    await t.k.start();
    const sent = await t.k.services.get('textAsk').askToJoin(TANAKA, { channelId: 'c9', name: 'ざつだん', usual: true }, { kind: 'dm', userId: 'u2' });
    expect(sent).toBe(true);
    expect(t.s.sent).toEqual(['DM: ねえ、ざつだん入っていい？']);
    expect(t.seen[0]!.messages.at(-1)!.text).toContain('たなかがざつだん（いつもの）にいる。聞く。');
    const answers: unknown[] = [];
    t.k.bus.on('brain.join-answer', (e) => void answers.push(e));
    t.msg('いいよ', { kind: 'dm', userId: 'u2' }, false, 'm3', TANAKA);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.seen[1]!.messages.at(-1)!.text).toContain('ざつだんに入っていいか聞いた。');
    expect(t.s.joins).toEqual(['c9 (on her own)']);
    expect(answers).toEqual([{ personId: 'u2', joined: true }]);
    await t.k.stop();
  });

  it('invited while the owner is in no call: with a usual place she asks "the usual place?", and a yes joins there', async () => {
    const t = setup({ はいろ: '⟦react happy⟧\nいつものざつだんでいい？', うん: '⟦react happy join⟧\nおっけー、先に入ってる。' }, { config: { follow: false } });
    t.s.usual = { channelId: 'c9', name: 'ざつだん' };
    await t.k.start();
    t.msg('通話はいろ');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.seen[0]!.messages.at(-1)!.text).toContain('いつものざつだんでいいか聞く。');
    t.msg('うん');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.seen[1]!.messages.at(-1)!.text).toContain('いつものざつだんでいいか聞く。'); // "yes" alone still counts as the invitation
    expect(t.s.joins).toEqual(['called in DM']);
    await t.k.stop();
  });

  it('lines the log has and she does not have in mind come back (after a restart: the last ones), so a plain yes is understood', async () => {
    const rows = [
      { id: 1, role: 'user', text: 'ゲームしよ', speaker_id: 'owner', interrupted: 0 },
      { id: 2, role: 'assistant', text: 'いいよ、何する？', speaker_id: null, interrupted: 0 },
    ];
    const memory = { log: { sessionId: 's1', sessionIn: () => null, turns: () => rows }, names: () => ({}), settings: { ownerId: 'owner' }, heard: () => {}, said: () => 1, takeUserId: () => undefined, stageIndex: () => 2, namePlace: () => {} };
    const t = setup({}, { config: { follow: false }, memory });
    await t.k.start();
    t.k.bus.emit('kernel.started', {});
    expect(t.dialogue.lines.map((l) => l.text)).toEqual(['ゲームしよ', 'いいよ、何する？']);
    // said where she did not see it (lines 3 and 4 in the log only): only those come in
    rows.push({ id: 3, role: 'user', text: 'マリカーで', speaker_id: 'owner', interrupted: 0 }, { id: 4, role: 'assistant', text: 'おっけー', speaker_id: null, interrupted: 0 });
    t.msg('うん');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.dialogue.lines.slice(0, 4).map((l) => [l.id, l.text])).toEqual([[1, 'ゲームしよ'], [2, 'いいよ、何する？'], [3, 'マリカーで'], [4, 'おっけー']]);
    expect(t.seen[0]!.messages.map((m) => m.text).join('\n')).toContain('マリカーで');
    await t.k.stop();
  });

  it('a reply of hers is sent whole by default (no cutting); a cap still works when set', async () => {
    const t = setup({ ながい: '⟦react neutral⟧\nひとつめ。ふたつめ。みっつめ。' }, { config: { follow: false } });
    await t.k.start();
    t.msg('ながい話して');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent[0]).toBe('DM: ひとつめ。ふたつめ。みっつめ。');
    await t.k.stop();
    const c = setup({ ながい: '⟦react neutral⟧\nひとつめ。ふたつめ。みっつめ。' }, { config: { follow: false, maxSentences: 1 } });
    await c.k.start();
    c.msg('ながい話して');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.s.sent[0]).toBe('DM: ひとつめ。');
    await c.k.stop();
  });

  it('asleep: messages wait, and are read together when she wakes, told she slept', async () => {
    const sleep = { asleep: true };
    const t = setup({}, { config: { follow: false }, sleep });
    await t.k.start();
    t.msg('起きてる？');
    t.msg('おーい');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toEqual([]);
    sleep.asleep = false;
    t.k.bus.emit('brain.sleep', { state: 'awake', why: 'test' });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.s.sent).toEqual(['DM: ふーん。']);
    const last = t.seen.at(-1)!.messages.at(-1)!.text;
    expect(last).toContain('起きてる？\nおーい');
    expect(last).toContain('寝てた間の。');
    await t.k.stop();
  });

  it('someone else invites her to their call: she may join it (within their replies a day), with a word once in', async () => {
    const t = setup({ 通話: '⟦react happy join⟧\nいいよ、行く。' }, { config: { follow: false } });
    t.s.calls = [{ channelId: 'c7', name: 'げーむ', people: [{ id: 'u2', name: 'たなか', owner: false }] }];
    await t.k.start();
    t.msg('通話こない？', { kind: 'dm', userId: 'u2' }, false, 'm5', TANAKA);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.seen[0]!.messages.at(-1)!.text).toContain('誘われているなら join。');
    expect(t.s.joins).toEqual(['c7']);
    await t.k.stop();
  });

  it('25 replies a day to each: winding down near the end, then no answer', async () => {
    const t = setup({}, { config: { follow: false, perDay: 3, windDownFrom: 2 } });
    await t.k.start();
    for (let i = 0; i < 4; i++) {
      t.msg(`ねえ${i}`, { kind: 'dm', userId: 'u2' }, false, `m${i}`, TANAKA);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(t.s.sent).toHaveLength(3);
    // the second reply has a 50% chance to wind down (the dice say 0.5: no), the third 100%
    expect(t.seen.map((r) => r.messages.at(-1)!.text.includes('そろそろ切り上げる。'))).toEqual([false, false, true]);
    // the owner is not limited
    for (let i = 0; i < 4; i++) {
      t.msg(`ねえ${i}`);
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(t.s.sent).toHaveLength(7);
    await t.k.stop();
  });

  it('the wind-down chance rises to 1 at the limit', () => {
    expect([19, 20, 21, 25, 26].map((n) => Math.round(windDownChance(n, 20, 25) * 100))).toEqual([0, 17, 33, 100, 100]);
  });
});

describe('one more message', () => {
  it('the chance: closeness and high spirits raise it; halved with each in a row; none past max', () => {
    const w = { bias: -0.3, closeness: 0.3, mood: 3, decay: 0.5, max: 4, goodbye: 0.5, shortChars: 20, longChars: 40 };
    const at = (o: { stage?: number; mood?: number; sent?: number; chars?: number }) => Math.round(moreChance(w, { stage: 2, mood: 0.3, moodBase: 0.3, sent: 1, ...o }) * 100);
    expect([1, 2, 3].map((sent) => at({ sent }))).toEqual([57, 29, 14]);
    expect(at({ sent: 4 })).toBe(0);
    expect(at({ mood: 0.6 })).toBe(77);
    expect(at({ stage: 0 })).toBe(43);
    // a long message of hers: less likely to add more
    expect([10, 20, 40, 60, 100].map((chars) => at({ chars }))).toEqual([57, 57, 35, 21, 8]);
  });
});
