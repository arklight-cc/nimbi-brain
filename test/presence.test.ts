import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule, type Session } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextByeTurns, PersonaModule, PresenceModule, type ContextSource } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const owner: Session = { permissions: new Set(['observe', 'talk', 'control', 'memory']) };
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

function setup(config: Record<string, unknown> = {}, o: { random?: number; dataRoot?: string } = {}) {
  const s = { channel: null as string | null, owner: 'c1' as string | null, busy: false, speaking: false, playing: false, spoke: [] as string[], calls: [] as string[] };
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
    new PresenceModule({ random: () => o.random ?? 0.9 }),
    provider('talk', talk),
    provider('hearing', { get speaking() { return s.speaking; } }),
    provider('speech', { get playing() { return s.playing; }, clear: () => s.calls.push('clear') }),
    provider('voice', voice),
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
  return { k, s, contexts, ended, heard, exec, dataRoot };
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

  it('counts goodbyes down', () => {
    expect(nextByeTurns(0, true, 2)).toBe(2);
    expect(nextByeTurns(2, false, 2)).toBe(1);
    expect(nextByeTurns(0, false, 2)).toBe(0);
  });
});
