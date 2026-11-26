import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { energyAfter, loadPersona, PersonaModule, planTime, quietestHours, SleepModule, wakeChance, type ContextSource, type Plan } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const w = loadPersona(join(fixtures, 'persona-ja')).sleep!;
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });
const HOUR = 3_600_000;

describe('energy, waking, and her hours', () => {
  it('energy stays up for a while, then falls at a fair speed', () => {
    expect([8, 10, 12, 14, 16, 18].map((h) => Math.round(energyAfter(w, h) * 100))).toEqual([98, 94, 79, 50, 21, 6]);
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

  function setup(o: { stage?: number; plans?: Plan[]; random?: number } = {}) {
    const s = { status: [] as string[], states: [] as string[], writes: [] as string[], channel: null as string | null };
    const contexts: ContextSource[] = [];
    const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, sleep: { window: [2, 10] } }, dataRoot: mkdtempSync(join(tmpdir(), 'sleep-')) });
    k.add(
      new PersonaModule(),
      new SleepModule({ random: () => o.random ?? 0.5 }),
      provider('status', { current: 'online', set: (x: string) => s.status.push(x) }),
      provider('voice', { get channelId() { return s.channel; }, ownerChannel: () => null }),
      provider('memory', { settings: { ownerId: 'owner' }, log: null, plans: (who?: string) => (o.plans ?? []).filter((p) => !who || p.with === who), stageIndex: () => o.stage ?? 0, names: () => ({}) }),
      provider('talk', { addContext: (c: ContextSource) => contexts.push(c), addProactiveContext: () => {} }),
      provider('textAsk', { write: async (_p: unknown, _v: unknown, note: string) => (s.writes.push(note), true) }),
    );
    k.bus.on('brain.sleep', ({ state }) => void s.states.push(state));
    return { k, s, contexts, sleep: () => k.services.get('sleep'), logs: () => k.logs.recent().map((r) => r.msg) };
  }

  it('falls asleep in her hours (a moon), and wakes after eight, told she slept', async () => {
    const p = setup();
    await p.k.start();
    p.k.bus.emit('kernel.started', {});
    await vi.advanceTimersByTimeAsync(3 * HOUR + 59 * 60_000); // 1:59
    expect(p.sleep().state).toBe('awake');
    await vi.advanceTimersByTimeAsync(2 * 60_000); // 2:01
    expect(p.sleep().asleep).toBe(true);
    expect(p.s.status.at(-1)).toBe('idle');
    await vi.advanceTimersByTimeAsync(8 * HOUR);
    expect(p.sleep().state).toBe('awake');
    expect(p.s.status.at(-1)).toBe('online');
    expect((await p.contexts[0]!('x'))?.note).toBe('8時間寝た。');
    expect((await p.contexts[0]!('x'))?.note).toBeUndefined(); // only once
    expect(p.s.states).toEqual(['asleep', 'awake']);
    await p.k.stop();
  });

  it('called while asleep: a stranger rarely wakes her; someone close calling again and again does, and she dozes off in about an hour', async () => {
    const far = setup({ stage: 0 });
    await far.k.start();
    await vi.advanceTimersByTimeAsync(4 * HOUR + 60_000);
    for (let i = 0; i < 3; i++) expect(far.sleep().called('u2')).toBe(false); // 5%, 12%, 20% < 0.5
    await far.k.stop();

    const close = setup({ stage: 3 });
    await close.k.start();
    await vi.advanceTimersByTimeAsync(60_000); // 4:02 (the far one moved the clock)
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
    await vi.advanceTimersByTimeAsync(2 * 60_000); // 3:31
    expect(p.sleep().asleep).toBe(true);
    await p.k.stop();
  });

  it('worn out in a call, she dozes off there', async () => {
    const p = setup();
    p.s.channel = 'c1';
    await p.k.start();
    await vi.advanceTimersByTimeAsync(10 * HOUR); // 8:00, awake since 22:00: 10 h, in her hours but in a call
    expect(p.sleep().state).toBe('awake');
    await vi.advanceTimersByTimeAsync(8 * HOUR); // 18 h awake: worn out
    expect(p.sleep().state).toBe('dozing');
    p.s.channel = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.sleep().state).toBe('asleep');
    await p.k.stop();
  });
});
