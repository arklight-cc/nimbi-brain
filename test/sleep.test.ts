import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bodyState, planAt, energyOf, loadPersona, PersonaModule, planTime, quietestHours, settleBedtime, shiftBedtime, sinceBedtime, SleepModule, wakeChance, type ContextSource, type Plan } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const w = loadPersona(join(fixtures, 'persona-ja')).sleep!;
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });
const HOUR = 3_600_000;

describe('energy, waking, and her hours', () => {
  it('energy: up through the day, falling near her bedtime (hours awake and her body clock); fun keeps her up', () => {
    // a usual day: up at 10, bedtime 2
    const at = (h: number, lively = 0) => Math.round(energyOf(w, { awake: (h - 10 + 24) % 24, d: sinceBedtime(h, 2), hours: 8, lively }) * 100);
    expect([18, 22, 0, 1, 2, 3, 4].map((h) => at(h))).toEqual([100, 93, 69, 42, 21, 11, 6]);
    expect(at(4, 0.8)).toBe(17); // a lively talk at 4: not worn out yet
  });
  it('a late night moves her bedtime, and it takes days to come back', () => {
    // asleep at 5 instead of 2: 60% of 3 h -> 3:48; then back an hour a day
    const late = shiftBedtime(w, 2, 5);
    expect(late).toBeCloseTo(3.8);
    expect(settleBedtime(w, late, 2)).toBeCloseTo(2.8);
    expect(settleBedtime(w, settleBedtime(w, late, 2), 2)).toBeCloseTo(2);
    expect(shiftBedtime(w, 2, 6)).toBeCloseTo(4); // at most 2 h a night
    expect(shiftBedtime(w, 21, 16.8)).toBe(21); // an afternoon nap moves nothing
    expect((['awake', 'groggy', 'dozing', 'bed', 'asleep'] as const).map(bodyState)).toEqual(['awake', 'drowsy', 'drowsy', 'away', 'asleep']);
    expect(sinceBedtime(1, 23)).toBe(2);
    expect(sinceBedtime(22, 2)).toBe(-4);
  });
  it('called while asleep: likelier the closer they are and the more often', () => {
    expect([wakeChance(w, 0, 1), wakeChance(w, 0, 3), wakeChance(w, 3, 1), wakeChance(w, 3, 3)].map((p) => Math.round(p * 100))).toEqual([5, 20, 35, 73]);
  });
  it('when a promise is: the day it was made plus the days said, at the time said', () => {
    const made = new Date(2026, 10, 26, 23, 0).getTime();
    expect(new Date(planTime(made, 1, '10:00').at).toLocaleString('ja-JP')).toBe('2026/11/27 10:00:00');
    expect(new Date(planTime(made, null, '10:00').at).toLocaleString('ja-JP')).toBe('2026/11/27 10:00:00'); // passed today: tomorrow
    expect(planTime(made, 2, '')).toEqual({ at: new Date(2026, 10, 28, 12, 0).getTime(), dayOnly: true });
  });
  it('her hours: the quietest run of the owner\'s day', () => {
    // they talk from 12 to 23 every day: the quietest eight hours start after midnight
    const day = new Date(2026, 10, 20).getTime();
    const times = Array.from({ length: 12 * 7 }, (_, i) => day + Math.floor(i / 12) * 24 * HOUR + (12 + (i % 12)) * HOUR);
    expect(quietestHours(times, 8)).toEqual([0, 8]);
  });
});

describe('sleeping', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 26, 22, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(o: { stage?: number; plans?: Plan[]; random?: number; llm?: string } = {}) {
    const s = { status: [] as string[], states: [] as string[], writes: [] as string[], channel: null as string | null };
    const contexts: ContextSource[] = [];
    const list: Plan[] = [...(o.plans ?? [])];
    const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, sleep: { window: [2, 10] } }, dataRoot: mkdtempSync(join(tmpdir(), 'sleep-')) });
    k.add(
      new PersonaModule(),
      new SleepModule({ random: () => o.random ?? 0.5 }),
      provider('status', { current: 'online', set: (x: string) => s.status.push(x) }),
      provider('voice', { get channelId() { return s.channel; }, ownerChannel: () => null }),
      provider('memory', { settings: { ownerId: 'owner' }, log: null, store: { events: () => [] }, plans: (who?: string) => list.filter((p) => !who || p.with === who), addPlan: (p: Plan) => list.push(p), dropPlan: (p: Plan) => {
        const i = list.findIndex((q) => q.with === p.with && q.what === p.what && q.at === p.at);
        return i >= 0 && list.splice(i, 1).length > 0;
      }, stageIndex: () => o.stage ?? 0, names: () => ({ owner: 'あなた' }) }),
      provider('talk', { addContext: (c: ContextSource) => contexts.push(c), addProactiveContext: () => {} }),
      ...(o.llm ? [provider('llm', { forRole: () => ({ async *stream() { yield o.llm!; } }) })] : []),
      provider('textAsk', { write: async (_p: unknown, _v: unknown, note: string) => (s.writes.push(note), true) }),
    );
    k.bus.on('brain.sleep', ({ state }) => void s.states.push(state));
    return { k, s, list, contexts, sleep: () => k.services.get('sleep'), logs: () => k.logs.recent().map((r) => r.msg) };
  }

  it('falls asleep in her hours (a moon), and wakes after eight, told she slept', async () => {
    const p = setup();
    await p.k.start();
    p.k.bus.emit('kernel.started', {});
    await vi.advanceTimersByTimeAsync(3 * HOUR + 59 * 60_000); // 1:59
    expect(p.sleep().state).toBe('awake');
    await vi.advanceTimersByTimeAsync(2 * 60_000); // 2:01: in bed (a moon), not asleep yet
    expect(p.sleep().state).toBe('bed');
    expect(p.sleep().away).toBe(true);
    expect(p.s.status.at(-1)).toBe('idle');
    // full of energy and calm: 5 + 25 min (the dice in the middle) before sleep comes
    await vi.advanceTimersByTimeAsync(28 * 60_000);
    expect(p.sleep().state).toBe('bed');
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(p.sleep().asleep).toBe(true);
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(p.sleep().state).toBe('awake');
    expect(p.s.status.at(-1)).toBe('online');
    expect((await p.contexts[0]!('x'))?.note).toBe('8時間寝た。');
    expect((await p.contexts[0]!('x'))?.note).toBeUndefined(); // only once
    expect(p.s.states).toEqual(['bed', 'asleep', 'awake']);
    await p.k.stop();
  });

  it('in bed: she may still answer a message, likelier at first; it keeps her up a little', async () => {
    const p = setup({ random: 0.3 });
    await p.k.start();
    await vi.advanceTimersByTimeAsync(4 * HOUR + 60_000); // 2:01, in bed; sleep in 5 + 25·(0.7 + 0.3·0.6) = 27 min
    expect(p.sleep().state).toBe('bed');
    expect(p.sleep().bedReply()).toBe(true); // 60% at first > 0.3
    await vi.advanceTimersByTimeAsync(25 * 60_000); // close to sleep: about a fifth
    expect(p.sleep().bedReply()).toBe(false);
    expect((await p.contexts[0]!('x'))?.note).toContain('布団。');
    await p.k.stop();
  });

  it('called while asleep: a stranger rarely wakes her; someone close calling again and again does, and she dozes off in about an hour', async () => {
    const far = setup({ stage: 0 });
    await far.k.start();
    await vi.advanceTimersByTimeAsync(4 * HOUR + 32 * 60_000); // in bed at 2:00, asleep at 2:30
    expect(far.sleep().asleep).toBe(true);
    for (let i = 0; i < 3; i++) expect(far.sleep().called('u2')).toBe(false); // 5%, 12%, 20% < 0.5
    await far.k.stop();

    const close = setup({ stage: 3 });
    await close.k.start();
    // 2:32 (the far one moved the clock): nobody for 20 min -> in bed at 2:52, asleep about 30 min later
    await vi.advanceTimersByTimeAsync(52 * 60_000);
    expect(close.sleep().asleep).toBe(true);
    expect(close.sleep().called()).toBe(false); // 35%
    expect(close.sleep().called()).toBe(true); // 55%
    expect(close.sleep().state).toBe('groggy');
    expect((await close.contexts[0]!('x'))?.note).toBe('寝ぼけ。');
    await vi.advanceTimersByTimeAsync(61 * 60_000); // dozes off again after 45 + 0.5·30 = 60 min
    expect(close.sleep().state).toBe('asleep');
    await close.k.stop();
  });

  it('a promise: she stays up for it, reminds them at its time, and tells replies about it', async () => {
    const at = new Date(2026, 10, 27, 2, 30).getTime();
    const p = setup({ plans: [{ what: 'ゲーム', with: 'owner', at, dayOnly: false, madeAt: Date.now() }] });
    await p.k.start();
    expect((await p.contexts[0]!('x'))?.note).toBe('約束: 11月27日（金）2時30分にゲーム。');
    await vi.advanceTimersByTimeAsync(4 * HOUR + 31 * 60_000); // 2:31: awake past 2:00 (the promise within an hour)
    expect(p.s.writes).toEqual(['約束（ゲーム）。']);
    expect(p.sleep().state).toBe('awake');
    // up for the promise's first hour, then asleep
    await vi.advanceTimersByTimeAsync(58 * 60_000); // 3:29
    expect(p.sleep().state).toBe('awake');
    await vi.advanceTimersByTimeAsync(2 * 60_000); // 3:31: to bed
    expect(p.sleep().state).toBe('bed');
    await p.k.stop();
  });

  it('worn out in a call, she dozes off there', async () => {
    const p = setup();
    p.s.channel = 'c1';
    await p.k.start();
    await vi.advanceTimersByTimeAsync(10 * HOUR); // 8:00, awake since 22:00: 10 h, in her hours but in a call
    expect(p.sleep().state).toBe('awake');
    await vi.advanceTimersByTimeAsync(10 * HOUR); // 18:00, 20 h awake: worn out (7%)
    expect(p.sleep().state).toBe('dozing');
    p.s.channel = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.sleep().state).toBe('asleep');
    await p.k.stop();
  });

  it('she goes to bed when she says so (sleep in the header); near her bedtime replies are told she may', async () => {
    const p = setup();
    await p.k.start();
    await vi.advanceTimersByTimeAsync(3 * HOUR + 10 * 60_000); // 1:10, within an hour of her bedtime
    p.k.bus.emit('brain.heard', { kind: 'turn', text: 'まだ起きてる？', durationMs: 0, duringSpeech: false, laughed: false, via: 'text' });
    expect((await p.contexts[0]!('x'))?.note).toContain('寝る時間。');
    p.k.bus.emit('brain.said', { said: 'もう寝るね、おやすみ', proactive: false, act: 'sleep', via: 'text' });
    expect(p.sleep().state).toBe('bed');
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    expect(p.sleep().asleep).toBe(true);
    // asleep at 1:40 instead of 2: her bedtime moves 60% of the way, to 1:48
    const out: string[] = [];
    await p.k.commands.exec('sleep', { permissions: new Set(['control'] as const) }, { out: (l) => out.push(l), err: () => {} });
    expect(out[0]).toContain('her bedtime now 1:48 (usually 2:00)');
    await p.k.stop();
  });

  it('tells a module started after it (the body) her state again', async () => {
    const p = setup();
    const body: string[] = [];
    p.k.bus.on('body.state', ({ state }) => void body.push(state));
    await p.k.start();
    const before = body.length;
    p.k.bus.emit('module.started', { id: 'body' });
    expect(body.length).toBe(before + 1);
    expect(body.at(-1)).toBe('awake');
    await p.k.stop();
    // stopped: no more
    p.k.bus.emit('module.started', { id: 'body' });
    expect(body.length).toBe(before + 1);
  });

  it('sleep hold keeps her in a state whatever the clock says, for trying things; off lets the clock move her again', async () => {
    const p = setup();
    const body: string[] = [];
    p.k.bus.on('body.state', ({ state }) => void body.push(state));
    await p.k.start();
    const run = async (...args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await p.k.commands.exec(['sleep', ...args].join(' '), { permissions: new Set(['control'] as const) }, { out: (l) => out.push(l), err: (l) => err.push(l) });
      return { code, out, err };
    };
    expect((await run('hold', 'awake')).out[0]).toMatch(/^awake \(held\)/);
    // through her whole night, and told to sleep: awake
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    p.k.bus.emit('brain.said', { said: 'もう寝るね、おやすみ', proactive: false, act: 'sleep', via: 'text' });
    expect(p.sleep().state).toBe('awake');
    expect((await run('now')).code).toBe(1);
    expect(p.sleep().state).toBe('awake');
    // held asleep, then let go
    await run('hold', 'asleep');
    expect(p.sleep().asleep).toBe(true);
    expect(body.at(-1)).toBe('asleep');
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(p.sleep().asleep).toBe(true);
    expect((await run('hold', 'sideways')).code).toBe(2);
    // let go at 16:00, held asleep since 6:00: past her eight hours, she wakes within the minute
    expect((await run('hold', 'off')).out[0]).not.toContain('(held)');
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(p.sleep().state).toBe('awake');
    await p.k.stop();
  });

  it('woken from a dream she remembers it, and the first reply is told (as a dream, blurred while groggy)', async () => {
    const p = setup({ stage: 3, random: 0.3, llm: '夢の中で、ペンギンと数学の宿題をしていた。' });
    await p.k.start();
    await vi.advanceTimersByTimeAsync(8 * HOUR); // 6:00, asleep since about 2:30: two cycles, the last a dream
    expect(p.sleep().asleep).toBe(true);
    expect(p.sleep().called()).toBe(true); // close: 35% > 0.3
    await vi.advanceTimersByTimeAsync(0);
    expect((await p.contexts[0]!('x'))?.note).toBe('寝ぼけ夢: 夢の中で、ペンギンと数学の宿題をしていた。寝ぼけ。');
    expect(p.logs().some((l) => l.includes('she remembers a dream'))).toBe(true);
    await p.k.stop();
  });

  it('the GUI lists promises as JSON, adds one with the owner and forgets one', async () => {
    const p = setup();
    await p.k.start();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    const me = { permissions: new Set(['observe', 'memory']) } as never;
    expect(await p.k.commands.exec('plan add 2026-12-20T19:30 映画を見る', me, io)).toBe(0);
    expect(await p.k.commands.exec('plan add 2026-12-24 ケーキ', me, io)).toBe(0);
    expect(await p.k.commands.exec('plan add 2026-02-30 だめ', me, io)).toBe(1);
    out.length = 0;
    expect(await p.k.commands.exec('plans --json', me, io)).toBe(0);
    const rows = out.map((l) => JSON.parse(l) as { at: number; dayOnly: boolean; what: string; name: string });
    expect(rows.map((r) => [r.what, r.dayOnly, r.name])).toEqual([['映画を見る', false, 'あなた'], ['ケーキ', true, 'あなた']]);
    expect(new Date(rows[0]!.at).getHours()).toBe(19);
    expect(await p.k.commands.exec(`plan drop ${rows[0]!.at} 映画を見る`, me, io)).toBe(0);
    expect(await p.k.commands.exec(`plan drop ${rows[0]!.at} 映画を見る`, me, io)).toBe(1);
    expect(p.list.map((q) => q.what)).toEqual(['ケーキ']);
    await p.k.stop();
  });
  it('reads a promise day, with or without a time', () => {
    expect(planAt('2026-12-24')?.dayOnly).toBe(true);
    expect(new Date(planAt('2026-12-24')!.at).getHours()).toBe(12);
    expect(planAt('2026-12-24T07:05')?.dayOnly).toBe(false);
    expect(planAt('2026-13-01')).toBeNull();
    expect(planAt('tomorrow')).toBeNull();
  });
});
