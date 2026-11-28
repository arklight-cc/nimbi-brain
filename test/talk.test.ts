import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  Kernel,
  type HeardUtterance,
  type HearingService,
  type LlmProvider,
  type LlmRequest,
  type NimbiModule,
  type Session,
  type SpeechLine,
  type SpeechLineState,
  type SpeechService,
  type SpeechTake,
  type SpeechTakeOptions,
} from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { loadLang, MemoryModule, MoodModule, PersonaModule, TalkModule, Words } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
const owner: Session = { permissions: new Set(['observe', 'talk', 'control', 'memory']) };

/** A mouth that queues sentences at once; finish() plays everything to the end. */
function fakeSpeech() {
  const calls: string[] = [];
  const takes: { lines: (SpeechLineState & { line: SpeechLine })[]; opts: SpeechTakeOptions; held: boolean; cancelled: boolean }[] = [];
  const speech: SpeechService = {
    get playing() {
      return takes.some((t) => !t.cancelled && t.lines.some((l) => l.played && !l.done));
    },
    take(opts: SpeechTakeOptions = {}): SpeechTake {
      const t = { lines: [] as (SpeechLineState & { line: SpeechLine })[], opts, held: !!opts.held, cancelled: false, first: 0 };
      takes.push(t);
      const queue = (l: SpeechLineState) => {
        l.played = true;
        if (!t.first) {
          t.first = 1;
          opts.onFirstAudio?.();
        }
      };
      return {
        get lines() {
          return t.lines;
        },
        get held() {
          return t.held;
        },
        get firstAudioAt() {
          return t.first;
        },
        add: async (line) => {
          const l = { text: line.text, played: false, done: false, line };
          t.lines.push(l);
          if (t.cancelled) return;
          if (!t.held && !t.first && opts.canStart && !opts.canStart()) {
            t.held = true;
            opts.onWait?.();
          }
          if (!t.held) queue(l);
        },
        settled: async () => {},
        release: () => {
          t.held = false;
          for (const l of t.lines) if (!l.played) queue(l);
        },
        cancel: () => {
          t.cancelled = true;
        },
      };
    },
    duck: (db) => calls.push(`duck ${db}`),
    restore: () => calls.push('restore'),
    finishCurrent: () => calls.push('finishCurrent'),
    clear: () => {
      calls.push('clear');
      for (const t of takes) t.cancelled = true;
    },
  };
  /** Plays queued sentences to the end (all, or only the first n). */
  const finish = (n = Infinity) => {
    for (const t of takes)
      for (const l of t.lines)
        if (l.played && !l.done && !t.cancelled && n-- > 0) {
          l.done = true;
          t.opts.onLineDone?.();
        }
  };
  const said = () => takes.flatMap((t) => t.lines.filter((l) => l.played).map((l) => `${l.text}${l.line.move ? `/${l.line.move}` : ''}`));
  return { speech, calls, finish, said };
}

function fakeHearing() {
  const state = { speaking: false, watching: null as number | null, accurate: new Map<number, string>() };
  const hearing: HearingService = {
    get speaking() {
      return state.speaking;
    },
    elapsedAudioMs: 0,
    watch: (from = 0) => {
      state.watching = from;
    },
    unwatch: () => {
      state.watching = null;
    },
    accurate: async (id) => {
      const t = state.accurate.get(id);
      if (t === undefined) throw new Error('gone');
      return { text: t, ms: 1 };
    },
    levels: { minVolumeDb: -26, quietMinDb: -38 },
    othersSpeaking: [],
    room: () => ({ talking: 0, speakers: 0, busy: 0, overlap: 0, loudDb: -100 }),
  };
  return { hearing, state };
}

function fakeLlm(replies: Record<string, string>, seen: LlmRequest[]): LlmProvider {
  return {
    name: 'fake',
    async *stream(req) {
      seen.push(req);
      const last = req.messages.at(-1)?.text ?? '';
      const key = Object.keys(replies).find((k) => last.includes(k)) ?? '';
      const r = replies[key] ?? '⟦react neutral⟧\nうん。';
      for (let i = 0; i < r.length; i += 3) yield r.slice(i, i + 3);
    },
    json: async () => ({}) as never,
    listModels: async () => [],
  };
}

const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

async function setup(replies: Record<string, string> = {}, talk: Record<string, unknown> = {}, o: { memory?: boolean; tts?: unknown; sleep?: unknown } = {}) {
  let t = 0;
  const now = () => t;
  const sp = fakeSpeech();
  const he = fakeHearing();
  const seen: LlmRequest[] = [];
  const llm = fakeLlm(replies, seen);
  const k = new Kernel({
    config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, talk: { warmup: false, pauseMs: { sentence: [0, 0], ellipsis: [0, 0] }, ...talk } },
    dataRoot: mkdtempSync(join(tmpdir(), 'talk-')),
  });
  k.add(new PersonaModule(), new MoodModule(), new TalkModule({ now, random: () => 0.1 }), provider('speech', sp.speech), provider('hearing', he.hearing), provider('llm', { forRole: () => llm }));
  if (o.memory) k.add(new MemoryModule());
  if (o.tts) k.add(provider('tts', o.tts));
  if (o.sleep) k.add(provider('sleep', o.sleep));
  await k.start();
  let id = 0;
  /** The owner says something: start, stop, end (quick text; accurate text if different). */
  const utter = async (quick: string, o: { accurate?: string; durationMs?: number; voicedMs?: number; peakDb?: number; event?: string; at?: number } = {}) => {
    const n = ++id;
    he.state.accurate.set(n, o.accurate ?? quick);
    k.bus.emit('hear.stop', { id: n, at: now() });
    const u: HeardUtterance = {
      id: n,
      quick: { text: quick, ms: 1 },
      fromEarly: false,
      tags: o.event ? { event: o.event } : null,
      durationMs: o.durationMs ?? 1000,
      voicedMs: o.voicedMs ?? 800,
      avgDb: -20,
      peakDb: o.peakDb ?? -15,
      quiet: false,
    };
    k.bus.emit('hear.end', u);
    await flush();
  };
  const heard: unknown[] = [];
  k.bus.on('brain.heard', (e) => {
    heard.push(e);
  });
  const advance = (ms: number) => {
    t += ms;
  };
  return { k, sp, he, seen, utter, heard, advance, now: () => t, logs: () => k.logs.recent().map((r) => r.msg) };
}

describe('the voice conversation', () => {
  it('someone else in the call: answered with their name when she is free, kept in the conversation while she talks', async () => {
    const s = await setup({ たなか: '⟦react neutral⟧\nおっ、たなかだ。', ゲーム: '⟦tease smug⟧\nまたゲーム？' });
    const other = (text: string) => s.k.bus.emit('hear.other', { userId: 'u2', name: 'たなか', text, durationMs: 900, voicedMs: 700, avgDb: -20, peakDb: -15, tags: null });
    other('うん'); // their backchannel passes
    expect(s.seen).toHaveLength(0);
    other('たなかです、よろしく');
    await flush();
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]!.messages.at(-1)!.text).toContain('［たなか］たなかです、よろしく');
    s.sp.finish();
    await flush();
    await s.utter('ゲームしてた'); // the owner; while she answers, the other speaks
    other('ぼくもやってた');
    await flush();
    expect(s.seen).toHaveLength(2);
    s.sp.finish();
    await flush();
    await s.utter('ゲーム楽しい');
    expect(s.seen[2]!.messages.map((m) => m.text).join('\n')).toContain('［たなか］ぼくもやってた');
    expect(s.logs().some((l) => l.startsWith('たなか (turn') && l.endsWith('(into the conversation)'))).toBe(true);
    await s.k.stop();
  });

  it('woken and groggy: she may not catch what was said, and answers nothing', async () => {
    const s = await setup({}, {}, { sleep: { asleep: false, state: 'groggy', energy: () => 0, called: () => true } });
    await s.utter('ねえ、聞いてる？');
    // groggy: 30% > the dice 0.1
    expect(s.seen).toHaveLength(0);
    expect(s.heard.at(-1)).toMatchObject({ kind: 'dropped' });
    expect(s.logs().some((l) => l.startsWith('  did not catch what the owner said') && l.includes('(groggy, 30%)'))).toBe(true);
    await s.k.stop();
  });

  it('a cough with no words: she may react (likely the first time, rarely again right after)', async () => {
    const s = await setup({ 咳をした: '⟦react neutral⟧\nだいじょうぶ？' });
    await s.utter('', { event: 'Cough', voicedMs: 100, peakDb: -30 });
    // closeness 0: σ(-0.5) = 38% > the dice 0.1
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]!.messages.at(-1)!.text).toContain('（咳をした）');
    s.sp.finish();
    await flush();
    await s.utter('', { event: 'Cough', voicedMs: 100, peakDb: -30 });
    // again within 5 minutes: σ(-3) = 5% < 0.1, so it passes
    expect(s.seen).toHaveLength(1);
    expect(s.logs().some((l) => l.includes('heard Cough (closeness 0, reacted to one lately -> 5%): letting it pass'))).toBe(true);
    await s.k.stop();
  });

  it('answers what was heard, with the accurate transcript, and says it with the move', async () => {
    const s = await setup({ ゲーム: '⟦tease smug⟧\nまたゲーム？ ほんと好きだよね。' });
    await s.utter('げーむしてた', { accurate: 'ゲームしてた' });
    expect(s.sp.said()).toEqual(['またゲーム？/tease', 'ほんと好きだよね。/tease']);
    expect(s.seen[0]!.messages.at(-1)!.text).toContain('ゲームしてた');
    s.sp.finish();
    expect(s.k.services.get('mood').value).toBe(0.4); // smug
    expect(s.heard).toEqual([{ kind: 'turn', text: 'ゲームしてた', durationMs: 1000, duringSpeech: false, laughed: false, via: 'voice' }]);
    await s.k.stop();
  });

  it('a sentence of only marks ("……") is a pause, not read aloud; a reply of only that says nothing', async () => {
    const s = await setup({ ゲーム: '⟦react neutral⟧\n……。わかった。', しりとり: '⟦react neutral⟧\n……' });
    await s.utter('ゲームしよう');
    expect(s.sp.said()).toEqual(['わかった。/react']);
    s.sp.finish();
    await flush();
    await s.utter('しりとりしよう');
    expect(s.sp.said()).toEqual(['わかった。/react']);
    expect(s.logs().some((l) => l === 'her (react, neutral) "……" (only a pause, nothing read aloud)')).toBe(true);
    await s.k.stop();
  });

  it('marks at the start or end of a sentence ("……ねえ", "映画？……") are not voiced; what she said keeps them', async () => {
    const s = await setup({ 映画: '⟦react neutral⟧\n……ねえ、映画？……' });
    await s.utter('映画みた');
    expect(s.sp.said()).toEqual(['ねえ、映画？/react']);
    expect(s.logs()).toContain('her (react, neutral) "…… / ねえ、映画？……"');
    await s.k.stop();
  });

  it('lets a backchannel pass while she talks, and answers one when she is quiet', async () => {
    const s = await setup({ こんにちは: '⟦react neutral⟧\nやっほー、来たね。' });
    await s.utter('うん');
    expect(s.seen).toHaveLength(1); // answered: she was quiet
    s.sp.finish();
    await flush();
    await s.utter('こんにちは');
    expect(s.sp.speech.playing).toBe(true);
    s.k.bus.emit('hear.start', { at: s.now() }); // talked over while she talks
    expect(s.he.state.watching).toBe(0);
    await s.utter('うん', { durationMs: 500 });
    expect(s.seen).toHaveLength(2);
    expect(s.logs().some((l) => l.includes('(backchannel') && l.endsWith('"うん"'))).toBe(true);
    await s.k.stop();
  });

  it('drops a short soft sound, but keeps a quick stop word', async () => {
    const s = await setup();
    await s.utter('あ？', { voicedMs: 100, peakDb: -30 });
    expect(s.heard.at(-1)).toMatchObject({ kind: 'dropped' });
    expect(s.seen).toHaveLength(0);
    await s.utter('待って', { voicedMs: 200, peakDb: -30, durationMs: 300 });
    expect(s.heard.at(-1)).toMatchObject({ kind: 'stop_command', text: '待って' });
    await s.k.stop();
  });

  it('stops when talked over long enough, and records only what was said', async () => {
    const s = await setup({ はなして: '⟦react neutral⟧\nあのね、きのうすごい夢を見たの。それでね、カメが出てきて、なぞなぞを出してきたんだよ。' }, { bargein: { yieldMinMs: 650, yieldMaxMs: 650 } });
    await s.utter('はなして');
    const before = s.sp.said().length;
    expect(before).toBeGreaterThan(1);
    s.k.bus.emit('hear.start', { at: s.now() });
    s.advance(700);
    s.k.bus.emit('hear.partial', { text: 'ちょっと聞いて私の話', audioMs: 700, ms: 5, at: s.now(), again: false });
    expect(s.sp.calls).toEqual(['duck -12', 'clear', 'restore']);
    expect(s.logs().some((l) => l.startsWith('[barge-in] stopped: talked over'))).toBe(true);
    expect(s.he.state.watching).toBeNull();
    await s.k.stop();
  });

  it('keeps what was heard and what was said in the log, cut off where she was stopped', async () => {
    const s = await setup({ はなして: '⟦react neutral⟧\nあのね、きのうすごい夢を見たの。それでね、カメが出てきて、なぞなぞを出してきたんだよ。' }, { bargein: { yieldMinMs: 650, yieldMaxMs: 650 } }, { memory: true });
    await s.utter('うん'); // a backchannel is kept too
    s.sp.finish();
    await flush();
    await s.utter('はなして', { event: 'Laughter' });
    s.sp.finish(1); // the first sentence was heard
    s.k.bus.emit('hear.start', { at: s.now() });
    s.advance(700);
    s.k.bus.emit('hear.partial', { text: 'ちょっと聞いて私の話', audioMs: 700, ms: 5, at: s.now(), again: false });
    await flush();
    const log = s.k.services.get('memory').log!;
    const rows = log.turns(log.sessionId!);
    expect(rows.filter((r) => r.role === 'user').map((r) => [r.kind, r.text, r.voice ?? null])).toEqual([
      ['backchannel', 'うん', null],
      ['turn', 'はなして', '{"event":"Laughter"}'],
    ]);
    const cut = rows.find((r) => r.interrupted)!;
    expect(cut.text).toBe('あのね、きのうすごい夢を見たの。');
    const line = s.k.services.get('talk').dialogue.lines.find((l) => l.id === cut.id)!;
    expect(line.text).toBe(cut.text);
    await s.k.stop();
  });

  it('a stop word stops her sooner', async () => {
    const s = await setup({ はなして: '⟦react neutral⟧\nあのね、きのうすごい夢を見たの。' }, { bargein: { yieldMinMs: 1000, yieldMaxMs: 1000 } });
    await s.utter('はなして');
    s.k.bus.emit('hear.start', { at: s.now() });
    s.advance(400);
    s.k.bus.emit('hear.partial', { text: '待って', audioMs: 400, ms: 5, at: s.now(), again: false }); // only the stop word: wait for one more
    expect(s.sp.calls).toEqual([]);
    s.advance(200);
    s.k.bus.emit('hear.partial', { text: '待って', audioMs: 600, ms: 0, at: s.now(), again: true });
    expect(s.sp.calls).toEqual(['duck -12', 'clear', 'restore']); // 600 >= 1000 * 0.5
    await s.k.stop();
  });

  it('starts the reply at the pause, and plays it if the end is the same', async () => {
    const s = await setup({ ゲーム: '⟦tease smug⟧\nまたゲーム？' });
    s.k.bus.emit('hear.early', { text: 'ゲームしてた', durationMs: 900 });
    await flush();
    expect(s.seen).toHaveLength(1);
    expect(s.sp.said()).toEqual([]); // kept back
    s.k.bus.emit('hear.stop', { id: 1, at: s.now() });
    s.he.state.accurate.set(1, 'ゲームしてた');
    s.k.bus.emit('hear.end', { id: 1, quick: { text: 'ゲームしてた', ms: 1 }, fromEarly: true, tags: null, durationMs: 900, voicedMs: 800, avgDb: -20, peakDb: -15, quiet: false });
    await flush();
    expect(s.seen).toHaveLength(1); // not made again
    expect(s.sp.said()).toEqual(['またゲーム？/tease']);
    await s.k.stop();
  });

  it('laughter alone gets a reply; laughter while she talks goes into the conversation after', async () => {
    const s = await setup({ 笑った: '⟦react happy⟧\nなに笑ってるの。', はなして: '⟦react neutral⟧\nあのね。' });
    await s.utter('', { event: 'Laughter' });
    expect(s.seen.at(-1)!.messages.at(-1)!.text).toContain('（笑った）');
    s.sp.finish();
    await flush();
    await s.utter('はなして');
    await s.utter('はは', { durationMs: 600 }); // while she talks ("あはは" has content: a turn)
    expect(s.seen).toHaveLength(2);
    s.sp.finish();
    await flush();
    await s.utter('はなして');
    const msgs = s.seen.at(-1)!.messages.map((m) => m.text);
    expect(msgs.some((t) => t === '（笑った）')).toBe(true);
    await s.k.stop();
  });

  it('notes that they laughed while saying it', async () => {
    const s = await setup();
    await s.utter('それな', { event: 'Laughter', accurate: 'それなほんとに' });
    expect(s.seen[0]!.messages.at(-1)!.text).toContain('笑いながら言った。');
    await s.k.stop();
  });

  it('commands: chat, stop, forget, and mood shows when she stops', async () => {
    const s = await setup({ やあ: '⟦react neutral⟧\nやっほー。' });
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await s.k.commands.exec('chat やあ', owner, io)).toBe(0);
    await flush();
    expect(s.sp.said()).toEqual(['やっほー。/react']);
    expect(await s.k.commands.exec('stop', owner, io)).toBe(0);
    expect(s.sp.calls).toContain('clear');
    expect(await s.k.commands.exec('forget', owner, io)).toBe(0);
    expect(await s.k.commands.exec('mood', owner, io)).toBe(0);
    expect(out).toEqual(['stopped', 'forgot the conversation', 'mood 0.3 (baseline 0.3); talked over, she stops after about 1.4 s, or 0.7 s with a stop word']);
    await s.k.stop();
  });

  it('claude: kept as Claude, marked with the name for the reply, and closeness is about Claude', async () => {
    const s = await setup({ こんにちは: '⟦react neutral⟧\nどうも。' }, {}, { memory: true });
    const io = { out: () => {}, err: () => {} };
    expect(await s.k.commands.exec('claude こんにちは', owner, io)).toBe(0);
    await flush();
    s.sp.finish();
    await flush();
    const log = s.k.services.get('memory').log!;
    expect(log.turns(log.sessionId!).filter((r) => r.role === 'user').map((r) => [r.speaker_id, r.text])).toEqual([['claude', 'こんにちは']]);
    const last = s.seen.at(-1)!.messages.at(-1)!.text;
    expect(last).toContain('［Claude］こんにちは');
    expect(s.logs()).toContain('Claude (text) "こんにちは"');
    expect(s.k.services.get('memory').closenessFor('［Claude］こんにちは')).toContain('Claude');
    await s.k.stop();
  });

  it('warms up at start: one token with the real persona, one sentence of speech, both thrown away', async () => {
    const synths: string[] = [];
    const s = await setup({}, { warmup: true }, { tts: { name: 'fake', synth: async (r: { text: string; move?: string }) => (synths.push(`${r.text}/${r.move}`), {}), listVoices: async () => [] } });
    await flush();
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]!.maxOutputTokens).toBe(1);
    expect(synths).toEqual(['あ。/react']);
    expect(s.sp.said()).toEqual([]);
    expect(s.logs().some((m) => /^warm-up: language model OK, speech OK \(\d+ ms\)$/.test(m))).toBe(true);
    await s.k.stop();
  });

  it('move says a sentence with a delivery; talk says the long talk', async () => {
    const s = await setup();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await s.k.commands.exec('move tease またそれ？', owner, io)).toBe(0);
    expect(s.sp.said()).toEqual(['またそれ？/tease']);
    expect(await s.k.commands.exec('move shout あ', owner, io)).toBe(1);
    expect(await s.k.commands.exec('talk', owner, io)).toBe(0);
    expect(s.sp.said().slice(1)).toEqual(['ねえ、聞いて。', '夢を見たの。']);
    expect(out).toEqual(['said it as tease', 'ERR move: wants a move (tease) and a sentence', 'saying 2 sentences']);
    await s.k.stop();
  });

  it('needs [heard] in the language pack', async () => {
    const lang = loadLang(join(fixtures, 'lang-ja'));
    expect(new Words(lang.heard!).matchStopWord('ちょっと待ってよ')).toEqual({ kind: 'command', word: 'ちょっと待って', rest: '', insist: false });
  });
});
