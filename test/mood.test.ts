import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type Session } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { loadPersona, MoodModule, nextMood, PersonaModule } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const persona = loadPersona(join(fixtures, 'persona-ja'));
const owner: Session = { permissions: new Set(['observe', 'talk', 'control', 'memory']) };

function brain(config: Record<string, unknown> = {}) {
  const k = new Kernel({
    config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, ...config },
    dataRoot: mkdtempSync(join(tmpdir(), 'brain-')),
  });
  return k.add(new MoodModule(), new PersonaModule());
}

describe('mood', () => {
  it('pulls back towards the baseline every reply, then moves by the feeling', () => {
    const m = persona.mood; // base 0.3, pull 0.3, smug +0.1
    expect(nextMood(0.3, 'smug', m)).toBe(0.4);
    expect(nextMood(0.4, 'neutral', m)).toBe(0.37); // 0.4 + (0.3 - 0.4) * 0.3
    expect(nextMood(1, 'happy', m)).toBe(0.94); // 1 - 0.21 + 0.15
    expect(nextMood(0.95, 'happy', { ...m, pull: 0 })).toBe(1); // capped at 1
    expect(nextMood(0.3, 'unknown', m)).toBe(0.3); // a feeling without a shift only pulls back
  });

  it('follows the feelings of replies and says so', async () => {
    const k = brain();
    const seen: number[] = [];
    k.bus.on('brain.mood', ({ value }) => { seen.push(value); });
    await k.start();
    const mood = k.services.get('mood');
    expect(mood.value).toBe(0.3);
    k.bus.emit('brain.feeling', { mood: 'smug' });
    k.bus.emit('brain.feeling', { mood: 'happy' });
    expect(seen).toEqual([0.4, 0.52]);
    expect(k.logs.recent().some((r) => r.msg === 'mood 0.4 -> 0.52 (happy)')).toBe(true);
    await k.stop();
  });

  it('the mood command shows and sets it, within 0 to 1', async () => {
    const k = brain();
    await k.start();
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
    expect(await k.commands.exec('mood', owner, io)).toBe(0);
    expect(await k.commands.exec('mood 0.9', owner, io)).toBe(0);
    expect(await k.commands.exec('mood 2', owner, io)).toBe(1);
    expect(out).toEqual(['mood 0.3 (baseline 0.3)', 'mood 0.9', 'ERR mood: wants a number from 0 to 1, got "2"']);
    expect(k.services.get('mood').value).toBe(0.9);
    await k.stop();
  });
});

describe('the persona module', () => {
  it('refuses a persona and a language pack in different languages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lang-'));
    writeFileSync(join(dir, 'lang.toml'), 'code = "en"\ntime = "x"\n[sentences]\nend = "."\nstops = "."\nphrase = "."\n[date]\nweekdays = ["Su","Mo","Tu","We","Th","Fr","Sa"]\nformat = "x"\n[speaker]\nopen = "["\nclose = "]"\n');
    const k = brain({ persona: { dir: join(fixtures, 'persona-ja'), langDir: dir } });
    await k.start();
    const persona = k.status().find((m) => m.id === 'brain.persona')!;
    expect(persona.state).toBe('failed');
    expect(persona.why).toContain('the persona is written in "ja" but the language pack is "en"');
    await k.stop();
  });

  it('a mood shift for a feeling the persona does not list is an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'persona-'));
    const good = JSON.parse(readFileSync(join(fixtures, 'persona-ja', 'persona.json'), 'utf8')) as { mood: { shift: Record<string, number> } };
    writeFileSync(join(dir, 'persona.json'), JSON.stringify({ ...good, mood: { ...good.mood, shift: { ...good.mood.shift, angry: -0.3 } } }));
    expect(() => loadPersona(dir)).toThrow('persona.mood.shift.angry: is not one of header.moods');
  });
});
