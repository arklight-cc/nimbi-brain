import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type NimbiModule, type TextAuthor, type TextPlace } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { askWaitMs, DropInModule, loadPersona, PersonaModule, wantToJoin, type CallToAsk } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const persona = loadPersona(join(fixtures, 'persona-ja'));
const w = persona.presence!.dropIn;
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });

describe('how much she wants to join', () => {
  it('closer, longer apart and chatting lately raise it; night and being turned down lower it', () => {
    const at = (o: Partial<Parameters<typeof wantToJoin>[1]>) => Math.round(wantToJoin(w, { stage: 0, hours: 0, chat: 0, night: false, turnedDown: 0, ...o }) * 100);
    expect(at({})).toBe(12); // σ(-2)
    expect(at({ stage: 2, hours: 24, chat: 5 })).toBe(82); // σ(-2 + 1.6 + 1.5·0.86 + 1·0.63)
    expect(at({ stage: 2, hours: 24, chat: 5, night: true, turnedDown: 2 })).toBe(9);
    expect(at({ hours: null })).toBe(33); // never talked: like a day apart
  });
  it('waits longer for an answer the closer they are and the more she wants to', () => {
    expect(Math.round(askWaitMs(w, 0, 0.2) / 60_000)).toBe(3); // 4 × 1 × 0.7
    expect(Math.round(askWaitMs(w, 3, 0.9) / 60_000)).toBe(14); // 4 × 2.5 × 1.4
  });
});

describe('joining a call on her own', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 1, 14) }); // daytime: she asks less at night
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(random: () => number) {
    const s = { channel: null as string | null, people: [{ id: 'u2', name: 'たなか', owner: false }], asks: [] as { person: TextAuthor; call: CallToAsk; via: TextPlace; again: boolean }[] };
    const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') } }, dataRoot: mkdtempSync(join(tmpdir(), 'dropin-')) });
    k.add(
      new PersonaModule(),
      new DropInModule({ random }),
      provider('voice', {
        get channelId() {
          return s.channel;
        },
        ownerChannel: () => null,
        calls: () => (s.people.length ? [{ channelId: 'c9', name: 'ざつだん', people: s.people }] : []),
      }),
      provider('textAsk', {
        askToJoin: async (person: TextAuthor, call: CallToAsk, via: TextPlace, o: { again?: boolean } = {}) => (s.asks.push({ person, call, via, again: !!o.again }), true),
      }),
      provider('presence', { usualPlace: () => ({ channelId: 'c9', name: 'ざつだん' }) }),
    );
    return { k, s, logs: () => k.logs.recent().map((r) => r.msg) };
  }

  it('asks the person in a call by DM, asks once more without an answer, then gives up', async () => {
    const p = setup(() => 0.01);
    await p.k.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.s.asks).toEqual([{ person: { id: 'u2', name: 'たなか', owner: false }, call: { channelId: 'c9', name: 'ざつだん', usual: true }, via: { kind: 'dm', userId: 'u2' }, again: false }]);
    expect(p.logs().some((l) => l.startsWith('wants to join ざつだん (her usual place), where たなか is: closeness 0, never talked'))).toBe(true);
    // waits 4 × 1 × (0.5 + 0.33) = 3.3 min, then asks again
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(p.s.asks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.s.asks.map((a) => a.again)).toEqual([false, true]);
    // asked twice (askMax): next time, gives up
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(p.logs().some((l) => l.includes('giving up for now'))).toBe(true);
    await p.k.stop();
  });

  it('a no counts against the next time; nothing while she is in a call or when nobody is', async () => {
    const p = setup(() => 0.01);
    await p.k.start();
    await vi.advanceTimersByTimeAsync(60_000);
    p.k.bus.emit('brain.join-answer', { personId: 'u2', joined: false });
    const out: string[] = [];
    await p.k.commands.exec('dropin', { permissions: new Set(['observe'] as const) }, { out: (l) => out.push(l), err: () => {} });
    expect(out[0]).toBe('ざつだん: たなか: closeness 0, never talked, 0 lines in the last hour, turned down 1.0 -> wants 13%');
    p.s.channel = 'c9';
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    p.s.channel = null;
    p.s.people = [];
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(p.s.asks).toHaveLength(1); // in the call, then nobody in one: no more asking
    await p.k.stop();
  });

  it('the dice say not this minute: she does not ask', async () => {
    const p = setup(() => 0.99);
    await p.k.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(p.s.asks).toEqual([]);
    await p.k.stop();
  });
});
