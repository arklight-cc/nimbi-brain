import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kernel, type LlmRequest, type NimbiModule, type Session, type TextPlace } from '@arklight/nimbi-kernel';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decideDm, dmChance, Dialogue, dmConfigSchema, DmModule, EMPTY_DM_STATE, loadLang, loadPersona, PersonaModule, reasonNote } from '../src/index.ts';

const fixtures = join('test', 'fixtures');
const persona = loadPersona(join(fixtures, 'persona-ja'));
const lang = loadLang(join(fixtures, 'lang-ja'));
const provider = (id: string, impl: unknown): NimbiModule => ({ id, provides: [id], needs: [], start: async (ctx) => ctx.services.provide(id as never, impl as never), stop: async () => {} });
const owner: Session = { permissions: new Set(['observe', 'talk', 'control', 'memory']) };
const H = 3_600_000;
const D = 24 * H;

function setup(o: { lastAgo: number | null; stage?: number; reply?: string; random?: number; config?: Record<string, unknown>; noText?: boolean }) {
  const seen: LlmRequest[] = [];
  const llm = {
    name: 'fake',
    async *stream(req: LlmRequest) {
      seen.push(req);
      yield o.reply ?? '⟦react happy⟧\nねえ、歯医者どうだった？';
    },
    json: async () => ({}) as never,
    listModels: async () => [],
  };
  const settings = { name: '', userName: '', extraPrompt: '', through: true, proactive: true, maxOutputTokens: 200, minSentenceChars: 0, splitFirstClause: false, minClauseChars: 3, maxSentences: 0, historyChars: 2500, historyDropChars: 0 };
  const dialogue = new Dialogue(llm, { persona, lang, settings, now: () => new Date(Date.now()) });
  const s = { sent: [] as string[], typing: 0, said: [] as string[], owner: null as string | null };
  const dataRoot = mkdtempSync(join(tmpdir(), 'dm-'));
  const k = new Kernel({ config: { persona: { dir: join(fixtures, 'persona-ja'), langDir: join(fixtures, 'lang-ja') }, dm: o.config ?? {} }, dataRoot });
  k.add(
    new PersonaModule(),
    new DmModule({ random: () => o.random ?? 0.1 }),
    provider('talk', { dialogue }),
    ...(o.noText
      ? []
      : [
          provider('text', {
            maxLength: 1900,
            send: async (p: TextPlace, t: string) => void s.sent.push(`${p.kind}: ${t}`),
            typing: async () => void s.typing++,
            react: async () => {},
          }),
        ]),
    provider('memory', {
      log: { lastSpokeBefore: (id: string, before: number) => (id === 'owner' && o.lastAgo !== null ? before - 1 - o.lastAgo : null) },
      store: null,
      words: null,
      settings: { ownerId: 'owner' },
      stageIndex: () => o.stage ?? 2,
      diaryFor: () => '## 日記\n- 昨日: 歯医者の話',
      closenessFor: () => '## 関係',
      said: (t: { text: string }) => (s.said.push(t.text), 7),
    }),
    provider('voice', { channelId: null, ownerChannel: () => s.owner }),
  );
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`) };
  return { k, s, seen, dialogue, out, run: (line: string) => k.commands.exec(line, owner, io), statePath: join(dataRoot, 'brain.dm', 'dm-state.json') };
}

describe('speaking first by DM: when (code only)', () => {
  const policy = dmConfigSchema.parse({});
  const at = new Date(2026, 10, 24, 15, 0).getTime();
  const base = { now: at, hour: 15, ownerInVoice: false, openTopics: 0, state: EMPTY_DM_STATE, policy, dayStart: new Date(2026, 10, 24).getTime() };

  it('after days without talking, as many as the stage allows; never at the first stage', () => {
    expect(decideDm({ ...base, stage: 2, lastUserAt: at - 5 * D })).toEqual({ ok: true, reason: { kind: 'absent', days: 5 } });
    expect(decideDm({ ...base, stage: 1, lastUserAt: at - 5 * D })).toEqual({ ok: false, why: 'no reason to send' });
    expect(decideDm({ ...base, stage: 0, lastUserAt: at - 30 * D })).toEqual({ ok: false, why: 'none at closeness stage 0' });
  });

  it('a story going on, after half a day; not in quiet hours, not while they are in a call', () => {
    expect(decideDm({ ...base, stage: 1, lastUserAt: at - 13 * H, openTopics: 1 })).toEqual({ ok: true, reason: { kind: 'open' } });
    expect(decideDm({ ...base, stage: 1, lastUserAt: at - 13 * H, openTopics: 1, hour: 8 }).ok).toBe(false);
    expect(decideDm({ ...base, stage: 1, lastUserAt: at - 13 * H, openTopics: 1, ownerInVoice: true })).toEqual({ ok: false, why: 'the owner is in a call' });
  });

  it('no chasing: the wait doubles per unanswered one', () => {
    const one = { ...EMPTY_DM_STATE, sent: [at - 30 * H], ignored: 1, countedAt: at - 30 * H };
    expect(decideDm({ ...base, stage: 3, lastUserAt: at - 5 * D, state: one })).toEqual({ ok: false, why: 'sent one a short while ago' });
    expect(decideDm({ ...base, stage: 3, lastUserAt: at - 5 * D, state: { ...one, sent: [at - 50 * H] } }).ok).toBe(true);
  });

  it('the chance: lower per unanswered one, higher the longer since they talked, scaled by closeness', () => {
    const w = persona.dm!.chance;
    const at2 = (o: { stage?: number; ignored?: number; hoursSince?: number }) => Math.round(dmChance(0.35, w, { stage: 2, ignored: 0, hoursSince: 120, ...o }) * 100);
    expect(at2({})).toBe(35);
    expect([1, 2, 3].map((ignored) => at2({ ignored }))).toEqual([17, 9, 4]);
    expect(at2({ hoursSince: 12 })).toBe(22); // 1 - e^-1
    expect(at2({ stage: 1 })).toBe(28);
    expect(at2({ stage: 0 })).toBe(0);
  });

  it('the reason and a way to begin go to the reply model', () => {
    const t = persona.dm!;
    expect(reasonNote(t, { kind: 'absent', days: 4.7 }, () => 0.6)).toBe('4日話していない。今回は、ヒマだと言う。');
    expect(reasonNote(t, { kind: 'open' }, () => 0.6)).toBe('続いている話がある。今回は、その後を聞く。');
  });
});

describe('speaking first by DM: the module', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 10, 24, 15, 0) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('two minutes after start, with a reason: she writes, types, sends, and it is kept', async () => {
    const m = setup({ lastAgo: 5 * D });
    await m.k.start();
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.advanceTimersByTimeAsync(20_000); // typing
    expect(m.s.sent).toEqual(['dm: ねえ、歯医者どうだった？']);
    expect(m.s.typing).toBeGreaterThan(0);
    expect(m.s.said).toEqual(['ねえ、歯医者どうだった？']);
    expect(m.dialogue.lines.map((l) => [l.role, l.text])).toEqual([['assistant', 'ねえ、歯医者どうだった？']]);
    const req = m.seen[0]!;
    const all = [...req.system.map((x) => x.text), ...req.messages.map((x) => x.text)].join('\n');
    expect(all).toContain('5日話していない。今回は、文句を言う。');
    expect(all).toContain('DM を考える番。');
    expect(all).toContain('## 日記');
    const st = JSON.parse(readFileSync(m.statePath, 'utf8'));
    expect(st.sent).toEqual([Date.now() - 20_000]); // the time of the check, before typing
    // the next check: not again so soon
    await m.run('dmcheck');
    expect(m.out.at(-1)).toMatch(/^not sending: already sent today/);
    await m.k.stop();
  });

  it('she may still choose not to: nothing sent, and not asked again for a while', async () => {
    const m = setup({ lastAgo: 5 * D, reply: '⟦silent neutral⟧' });
    await m.k.start();
    await m.run('dmcheck');
    expect(m.s.sent).toEqual([]);
    expect(JSON.parse(readFileSync(m.statePath, 'utf8')).skippedAt).toBe(Date.now());
    await m.run('dmcheck');
    expect(m.out.at(-1)).toMatch(/^not sending: chose not to send a short while ago/);
    await m.k.stop();
  });

  it('dmcheck --try writes one against the rules and only shows it', async () => {
    const m = setup({ lastAgo: 1 * H, stage: 0 });
    await m.k.start();
    await m.run('dmcheck');
    expect(m.out).toEqual(['not sending: none at closeness stage 0 (stage 0, 0 stories going on, 0 unanswered)']);
    await m.run('dmcheck --try');
    expect(m.s.sent).toEqual([]);
    expect(m.k.logs.recent().some((r) => r.msg === 'her (a DM draft, react, happy) "ねえ、歯医者どうだった？"')).toBe(true);
    expect(existsSync(m.statePath)).toBe(true); // the plain check saved; --try did not record a send
    expect(JSON.parse(readFileSync(m.statePath, 'utf8')).sent).toEqual([]);
    await m.k.stop();
  });

  it('without a text driver: no checks by themselves, and dmcheck only tries', async () => {
    const m = setup({ lastAgo: 5 * D, noText: true });
    await m.k.start();
    await vi.advanceTimersByTimeAsync(3 * H);
    expect(m.seen).toEqual([]);
    await m.run('dmcheck');
    expect(m.s.said).toEqual([]);
    expect(m.k.logs.recent().some((r) => r.msg.startsWith('her (a DM draft'))).toBe(true);
    await m.k.stop();
  });

  it('a reason, but the dice say not this time; turned off, no checks at all', async () => {
    const m = setup({ lastAgo: 5 * D, random: 0.9 });
    await m.k.start();
    await m.run('dmcheck');
    expect(m.out).toEqual(['a reason to send, but not this time (35%; stage 2, 0 unanswered)']);
    await m.k.stop();
    const off = setup({ lastAgo: 5 * D, config: { enabled: false } });
    await off.k.start();
    await vi.advanceTimersByTimeAsync(3 * H);
    expect(off.s.sent).toEqual([]);
    expect(off.seen).toEqual([]);
    await off.k.stop();
  });
});
