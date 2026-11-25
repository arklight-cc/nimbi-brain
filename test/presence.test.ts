import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule, type Session } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdChance, loadPersona, nextByeTurns, PersonaModule, PresenceModule, type ContextSource } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const persona = loadPersona(join(fixtures, 'persona-ja'));
const owner: Session = { permissions: new Set(['observe', 'talk', 'control', 'memory']) };
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

function setup(config: Record<string, unknown> = {}, o: { random?: number | (() => number); dataRoot?: string; lively?: number } = {}) {
  const s = { channel: null as string | null, owner: 'c1' as string | null, busy: false, speaking: false, playing: false, spoke: [] as string[], calls: [] as string[], others: {} as Record<string, string[]>, room: { talking: 0, speakers: 0, busy: 0, overlap: 0, loudDb: -100 } };
  const contexts: ContextSource[] = [];
  const dataRoot = o.dataRoot ?? mkdtempSync(join(tmpdir(), 'presence-'));
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, presence: config }, dataRoot });
  const talk = {
    get busy() {
      return s.busy;
    },
    speakUp: (kind: string) => (s.busy ? false : (s.spoke.push(kind), true)),
    interrupt: () => s.calls.push('interrupt'),
    forget: () => s.calls.push('forget'),
    addContext: (c: ContextSource) => contexts.push(c),
  };
  const voice = {
    get channelId() {
      return s.channel;
    },
    ownerChannel: () => s.owner,
    calls: () => {
      const by = new Map<string, { channelId: string; name: string; people: { id: string; name: string; owner: boolean }[] }>();
      const add = (ch: string, id: string, isOwner: boolean) => {
        if (!by.has(ch)) by.set(ch, { channelId: ch, name: `vc-${ch}`, people: [] });
        by.get(ch)!.people.push({ id, name: id, owner: isOwner });
      };
      if (s.owner) add(s.owner, 'owner', true);
      for (const [ch, ids] of Object.entries(s.others)) for (const id of ids) add(ch, id, false);
      return [...by.values()];
    },
    join: async (ch: string) => {
      s.channel = ch;
      s.calls.push(`join ${ch}`);
      return true;
    },
    leave: () => {
      const ch = s.channel!;
      s.channel = null;
      s.calls.push('leave');
      k.bus.emit('voice.left', { channelId: ch, reason: 'asked' });
    },
    setOutput: () => {},
  };
  k.add(
    new PersonaModule(),
    new PresenceModule({ random: typeof o.random === 'function' ? o.random : () => (o.random as number | undefined) ?? 0.9, now: () => new Date(2026, 10, 24, 22, 0).getTime() }),
    provider('talk', talk),
    provider('hearing', { get speaking() { return s.speaking; }, room: () => s.room }),
    provider('speech', { get playing() { return s.playing; }, clear: () => s.calls.push('clear') }),
    provider('voice', voice),
    ...(o.lively === undefined ? [] : [provider('liveliness', { value: o.lively, parts: () => ({}), silence: () => {} })]),
  );
  const ended: string[] = [];
  k.bus.on('brain.call-ended', ({ reason }) => {
    ended.push(reason);
  });
  const heard = (text: string, via: 'voice' | 'text' = 'voice') => k.bus.emit('brain.heard', { kind: 'turn', text, durationMs: 500, duringSpeech: false, laughed: false, via });
  const exec = async (line: string) => {
    const out: string[] = [];
    const code = await k.commands.exec(line, owner, { out: (l) => out.push(l), err: (l) => out.push(`ERR ${l}`) });
    return { code, out };
  };
  return { k, s, contexts, ended, heard, exec, dataRoot, logs: () => k.logs.recent().map((r) => r.msg) };
}

describe('presence', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('called in: joins the owner, says a word, and follows them to another call', async () => {
    const p = setup();
    await p.k.start();
    p.k.bus.emit('kernel.started', {});
    expect(p.s.channel).toBeNull();
    expect((await p.exec('join')).code).toBe(0);
    expect(p.s.channel).toBe('c1');
    await vi.advanceTimersByTimeAsync(1200);
    expect(p.s.spoke).toEqual(['arrive']);
    p.k.bus.emit('voice.owner', { from: 'c1', to: 'c2' });
    await vi.advanceTimersByTimeAsync(0);
    expect(p.s.channel).toBe('c2');
    await p.k.stop();
  });

  it('greets when the owner joins her call, unless they speak first', async () => {
    const p = setup({ stay: 'always', voiceChannelId: 'c1' }, { random: 0.9 }); // 0.9: not at once; 6 + 0.9 * 14 = 18.6 s
    p.s.owner = null;
    await p.k.start();
    p.k.bus.emit('kernel.started', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(p.s.channel).toBe('c1');
    // the owner was not there at start: the last call ends after a minute (coming back sooner only cancels that)
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.ended).toEqual(['owner-left']);
    p.k.bus.emit('voice.owner', { from: null, to: 'c1' });
    p.s.owner = 'c1';
    await vi.advanceTimersByTimeAsync(18_500);
    expect(p.s.spoke).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(p.s.spoke).toEqual(['greet']);
    // again, but they speak first
    p.k.bus.emit('voice.owner', { from: 'c1', to: null });
    p.k.bus.emit('voice.owner', { from: null, to: 'c1' });
    p.k.bus.emit('hear.start', { at: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.s.spoke).toEqual(['greet']);
    await p.k.stop();
  });

  it('after a possible goodbye, notes it for two replies; a bye in the reply makes her leave', async () => {
    const p = setup();
    await p.k.start();
    await p.exec('join');
    const note = async () => (await p.contexts[0]!('x'))?.note;
    p.heard('じゃあおやすみ');
    expect(await note()).toBe('お別れなら bye と書く。');
    p.k.bus.emit('brain.said', { said: 'えー、もう？', proactive: false, via: 'voice' }); // she held them back
    p.heard('いや、ほんとに寝る');
    expect(await note()).toBe('お別れなら bye と書く。'); // one more
    p.k.bus.emit('brain.said', { said: 'しょうがないな、またね', proactive: false, act: 'bye', via: 'voice' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(p.s.channel).toBeNull();
    expect(p.ended).toEqual(['goodbye']);
    expect(p.s.calls).toEqual(['join c1', 'leave', 'interrupt', 'clear', 'forget']);
    p.heard('ただいま');
    expect(await note()).toBeUndefined(); // not in a call
    await p.k.stop();
  });

  it('lively talk: the dice hold them back, less each time; insisting lowers it; never past max', async () => {
    const rolls = [0.5, 0.5, 0.5, 0.5];
    const p = setup({}, { lively: 0.94, random: () => rolls.shift() ?? 0.5 });
    await p.k.start();
    await p.exec('join');
    const note = async () => (await p.contexts[0]!('x'))?.note;
    const held = () => p.k.bus.emit('brain.said', { said: 'えー、もう？', proactive: false, via: 'voice' });
    p.heard('じゃあおやすみ');
    expect(await note()).toBe('お別れなら引き止める。');
    expect(p.logs().at(-1)).toBe('  maybe goodbye: lively 0.94, closeness 0, held 0 -> hold 84%: holding them back');
    held();
    p.heard('えーでも眠いし'); // no goodbye word, still within the goodbye
    expect(p.logs().at(-1)).toBe('  maybe goodbye: lively 0.94, closeness 0, held 1 -> hold 42%: letting them go');
    expect(await note()).toBe('お別れなら bye と書く。');
    await p.k.stop();

    const q = setup({}, { lively: 0.94, random: 0.5 });
    await q.k.start();
    await q.exec('join');
    q.heard('もう本当に寝るね、おやすみ');
    expect(q.logs().at(-1)).toBe('  maybe goodbye: lively 0.94, closeness 0, insisting, held 0 -> hold 53%: holding them back');
    await q.k.stop();
  });

  it('the hold chance: by liveliness, closeness, insisting and night, halved each time, 0 after max', () => {
    const w = persona.presence!.hold;
    const at = (o: Partial<Parameters<typeof holdChance>[1]>) => Math.round(holdChance(w, { lively: 0.94, stage: 2, insist: false, hour: 22, held: 0, ...o }) * 100);
    expect([0, 1, 2].map((held) => at({ held }))).toEqual([93, 47, 23]);
    expect(at({ held: 3 })).toBe(0);
    expect(at({ lively: 0.46 })).toBe(44);
    expect(at({ lively: 0.15 })).toBe(11);
    expect(at({ insist: true })).toBe(76);
    expect(at({ hour: 2 })).toBe(84);
  });

  it('the owner leaves and does not come back: she leaves and the call ends', async () => {
    const p = setup({ endCallAfterLeaveSeconds: 60 });
    await p.k.start();
    await p.exec('join');
    p.k.bus.emit('voice.owner', { from: 'c1', to: null });
    p.s.owner = null;
    await vi.advanceTimersByTimeAsync(30_000);
    p.k.bus.emit('voice.owner', { from: null, to: 'c1' }); // back in time
    p.s.owner = 'c1';
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.s.channel).toBe('c1');
    p.k.bus.emit('voice.owner', { from: 'c1', to: null });
    p.s.owner = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.s.channel).toBeNull();
    expect(p.ended).toEqual(['owner-left']);
    await p.k.stop();
  });

  it('after a restart she joins again only if she was in that call', async () => {
    const p = setup();
    await p.k.start();
    await p.exec('join');
    await p.k.stop();
    const again = setup({}, { dataRoot: p.dataRoot });
    await again.k.start();
    again.k.bus.emit('kernel.started', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(again.s.channel).toBe('c1');
    await again.k.stop();
    // not in a call before: stays out
    const fresh = setup();
    await fresh.k.start();
    fresh.k.bus.emit('kernel.started', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.s.channel).toBeNull();
    await fresh.k.stop();
  });

  it('a marker for a call the owner has left: the call is ended unless they talk', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'presence-'));
    const p = setup({}, { dataRoot });
    p.s.owner = null;
    await p.k.start();
    const dir = join(dataRoot, 'brain.presence');
    writeFileSync(join(dir, 'in-call.json'), JSON.stringify({ channelId: 'c1', at: 0 }));
    p.k.bus.emit('kernel.started', {});
    await vi.advanceTimersByTimeAsync(0);
    expect(existsSync(join(dir, 'in-call.json'))).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.ended).toEqual(['owner-left']);
    await p.k.stop();
  });

  it('removed from the call by someone: cleans up and ends the call', async () => {
    const p = setup();
    await p.k.start();
    await p.exec('join');
    p.s.channel = null;
    p.k.bus.emit('voice.left', { channelId: 'c1', reason: 'removed' });
    expect(p.ended).toEqual(['removed']);
    expect((await p.exec('leave')).out).toEqual(['ERR leave: not in a call']);
    await p.k.stop();
  });

  it('her usual place: invited while the owner is in no call, she waits there, and leaves if they never come', async () => {
    const p = setup({ waitAloneSeconds: 120 });
    await p.k.start();
    const presence = p.k.services.get('presence');
    // she has been in c3 twice (someone was there, so its name is known)
    p.s.others = { c3: ['u2'] };
    for (let i = 0; i < 2; i++) {
      await presence.joinCall('c3', 'test');
      p.s.channel = null;
    }
    expect(presence.usualPlace()).toEqual({ channelId: 'c3', name: 'vc-c3' });
    p.s.others = {};
    p.s.owner = null;
    expect(await presence.joinOwner('invited', { arrive: true })).toBe(true);
    expect(p.s.channel).toBe('c3');
    await vi.advanceTimersByTimeAsync(2000);
    expect(p.s.spoke).toEqual([]); // nobody to say a word to
    await vi.advanceTimersByTimeAsync(30_000 + 60_000);
    expect(p.s.channel).toBe('c3'); // waiting alone: not after 60 s
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.s.channel).toBeNull();
    expect(p.logs().some((l) => l.includes('waiting alone at her usual place'))).toBe(true);
    await p.k.stop();
  });

  it('someone else still in her call keeps her there after the owner leaves', async () => {
    const p = setup();
    await p.k.start();
    await p.k.services.get('presence').joinCall('c1', 'test');
    p.s.others = { c1: ['u2'] };
    p.s.owner = null;
    p.k.bus.emit('voice.owner', { from: 'c1', to: null });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(p.s.channel).toBe('c1');
    p.s.others = {};
    await vi.advanceTimersByTimeAsync(30_000 + 60_000);
    expect(p.s.channel).toBeNull();
    await p.k.stop();
  });

  it('came on her own: listens first, a word once it is quiet, or she misses the moment in a busy room', async () => {
    const quietRoom = setup({}, { random: 0.5 });
    await quietRoom.k.start();
    quietRoom.s.room = { talking: 1, speakers: 2, busy: 0.2, overlap: 0, loudDb: -20 };
    await quietRoom.k.services.get('presence').joinCall('c1', 'test', { dropIn: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(quietRoom.s.spoke).toEqual([]); // someone is talking
    quietRoom.s.room = { ...quietRoom.s.room, talking: 0 };
    await vi.advanceTimersByTimeAsync(3000);
    expect(quietRoom.s.spoke).toEqual(['greet']); // miss 0.6 × 0.2 = 12% < the dice 0.5
    await quietRoom.k.stop();

    const busyRoom = setup({}, { random: 0.5 });
    await busyRoom.k.start();
    busyRoom.s.room = { talking: 2, speakers: 3, busy: 0.9, overlap: 0.4, loudDb: -15 };
    await busyRoom.k.services.get('presence').joinCall('c1', 'test', { dropIn: true });
    await vi.advanceTimersByTimeAsync(4000);
    busyRoom.s.room = { ...busyRoom.s.room, talking: 0 };
    await vi.advanceTimersByTimeAsync(4000);
    expect(busyRoom.s.spoke).toEqual([]); // 0.6 × 0.9 = 54% > 0.5: missed it
    expect(busyRoom.logs().some((l) => l.includes('missed the moment'))).toBe(true);
    await busyRoom.k.stop();
  });

  it('counts goodbyes down', () => {
    expect(nextByeTurns(0, true, 2)).toBe(2);
    expect(nextByeTurns(2, false, 2)).toBe(1);
    expect(nextByeTurns(0, false, 2)).toBe(0);
  });
});
