import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmRequest, type NimbiModule } from '@arklight/nimbi-kernel';
import { describe, expect, it } from 'vitest';
import { nimbiModules } from '../src/index.ts';

// 2026-12-08, the owner: the parts are apart. The brain starts with whatever other parts run, and a missing one
// only takes its own feature away; nothing stands in for it.
const fixtures = join('test', 'fixtures');
const llm = {
  name: 'fake',
  async *stream(_req: LlmRequest) {
    yield '⟦react neutral⟧\nふーん。';
  },
  json: async () => ({}) as never,
  listModels: async () => [],
};
const llmModule: NimbiModule = { id: 'llm', provides: ['llm'], start: async (ctx) => ctx.services.provide('llm', { forRole: () => llm } as never), stop: async () => {} };

function brain(...more: NimbiModule[]) {
  const k = new Kernel({
    config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, talk: { warmup: false } },
    dataRoot: mkdtempSync(join(tmpdir(), 'parts-')),
  });
  k.add(...Object.values(nimbiModules).map((make) => make()), ...more);
  return k;
}

describe('the brain without other parts', () => {
  it('with only a language model: every module runs, text talk is there, the voice is off', async () => {
    const k = brain(llmModule);
    await k.start();
    expect(k.status().filter((s) => s.state !== 'running')).toEqual([]);
    expect(k.services.has('talk')).toBe(true);
    expect(k.services.has('textAsk')).toBe(true);
    expect(k.services.get('talk').speakUp()).toBe(false); // no mouth: nothing aloud
    const logs = k.logs.recent().map((r) => r.msg);
    expect(logs).toContain('speaking aloud is off: no speech (she answers in text only)');
    expect(logs.some((m) => m.startsWith('speaking first is off: no speech'))).toBe(true);
    await k.stop();
  });

  it('with no part at all: every module still runs; the conversation is off', async () => {
    const k = brain();
    await k.start();
    expect(k.status().filter((s) => s.state !== 'running')).toEqual([]);
    expect(k.services.has('talk')).toBe(false);
    expect(k.services.has('textAsk')).toBe(false);
    expect(k.logs.recent().map((r) => r.msg)).toContain('the conversation is off: no language model (set llm.dialogue in the config)');
    await k.stop();
  });

  it('with a language model that has no model set: the same, and memory still keeps plans', async () => {
    const unset: NimbiModule = {
      id: 'llm',
      provides: ['llm'],
      start: async (ctx) => ctx.services.provide('llm', { forRole: (r: string) => { throw new Error(`llm.${r} is not set`); } } as never),
      stop: async () => {},
    };
    const k = brain(unset);
    await k.start();
    expect(k.status().filter((s) => s.state !== 'running')).toEqual([]);
    expect(k.services.has('talk')).toBe(false);
    expect(k.services.has('memory')).toBe(true);
    await k.stop();
  });
});
