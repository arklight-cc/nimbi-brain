import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type Session } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { Decaying, Liveliness, livelinessSchema, MoodModule, PersonaModule } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const owner: Session = { permissions: new Set(['observe', 'talk', 'control', 'memory']) };
const w = livelinessSchema.parse({});
const MIN = 60_000;

describe('how lively the talk is', () => {
  it('a count halves every half-life', () => {
    const d = new Decaying(5 * MIN);
    expect(d.value(0)).toBe(0);
    d.add(1000);
    d.add(1000);
    expect(d.value(1000 + 5 * MIN)).toBeCloseTo(1);
    expect(d.value(1000 + 10 * MIN)).toBeCloseTo(0.5);
  });

  it('laughs, a quick pace and high spirits make it lively; thin answers and quiet make it flat', () => {
    const at = 10 * MIN;
    const flat = new Liveliness(w, 0.3);
    for (let i = 0; i < 11; i++) flat.heard(at, { laughed: false, thin: false }); // about 1.5 a minute
    expect(flat.parts(at, 0.3).value).toBeCloseTo(0.15, 1);

    const lively = new Liveliness(w, 0.3);
    for (let i = 0; i < 29; i++) lively.heard(at, { laughed: i < 3, thin: false }); // about 4 a minute, 3 laughs
    const p = lively.parts(at, 0.6);
    expect(p.laughs).toBe(3);
    expect(p.perMinute).toBeCloseTo(4, 0);
    expect(p.value).toBeGreaterThan(0.93);

    const thin = new Liveliness(w, 0.3);
    for (let i = 0; i < 11; i++) thin.heard(at, { laughed: false, thin: true });
    thin.silence(at);
    expect(thin.parts(at, 0.3).value).toBeLessThan(0.01);
    thin.clear();
    expect(thin.parts(at, 0.3).weak).toBe(0);
  });

  it('in the mood module: counts what the owner says aloud, starts again after a call, and the lively command shows it', async () => {
    const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') } }, dataRoot: mkdtempSync(join(tmpdir(), 'lively-')) });
    k.add(new PersonaModule(), new MoodModule({ now: () => 10 * MIN }));
    await k.start();
    const live = k.services.get('liveliness');
    const before = live.value;
    const heard = (o: { text?: string; laughed?: boolean; via?: 'voice' | 'text' }) =>
      k.bus.emit('brain.heard', { kind: 'turn', text: o.text ?? 'きょうは楽しかった', durationMs: 500, duringSpeech: false, laughed: o.laughed ?? false, via: o.via ?? 'voice' });
    heard({ laughed: true });
    heard({});
    expect(live.parts().laughs).toBe(1);
    expect(live.value).toBeGreaterThan(before);
    heard({ via: 'text', laughed: true }); // text has its own pace
    expect(live.parts().laughs).toBe(1);
    heard({ text: 'うん' }); // thin
    expect(live.parts().weak).toBe(1);
    const out: string[] = [];
    await k.commands.exec('lively', owner, { out: (l) => out.push(l), err: (l) => out.push(l) });
    expect(out[0]).toMatch(/^lively 0\.\d\d \(laughs 1\.0, .+ turns a minute, mood 0\.3, thin 1\.0\)$/);
    k.bus.emit('brain.call-ended', { why: 'x', reason: 'asked' });
    expect(live.parts().laughs).toBe(0);
    await k.stop();
  });
});
