/**
 * Time alone (2026-11-28, decided with the owner): while she is awake and nobody has talked with her for a while
 * (no call, no messages), now and then the model writes what she did in that time, from the persona's texts.alone,
 * only what she can do now: the persona lists what she may do alone, each with the service it needs (a video,
 * a game, the web), and code puts in {can} the ones whose service is there and in {cannot} the rest, so turning
 * a tool on or off changes no text. Unlike a dream it really happened: it goes with her next replies
 * (the persona's [alone] note) so she can bring it up, and what she says of it is remembered like anything said.
 *
 * Code only judges when (idle long enough, a chance each check, a few a day); what she did is the model's.
 * Kept in memory.db (table alone), or state.db when there is no memory; the last day's are used.
 */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule, type VoiceService } from '@arklight/nimbi-kernel';
import { describeAgo, describeNow } from './dialogue/dialogue.ts';
import { personaTraits } from './dialogue/prompt.ts';
import { fill } from './text.ts';

export const aloneConfigSchema = z
  .object({
    on: z.boolean().default(true),
    /** Nobody has talked with her (voice or text) for this long: she is alone. */
    idleMinutes: z.number().positive().default(60),
    /** How often to look (minutes), and the chance each look that she did something worth telling. */
    everyMinutes: z.number().positive().default(10),
    chance: z.number().min(0).max(1).default(0.15),
    /** At most this many a day (the model costs), and one per stretch alone. */
    perDay: z.number().int().nonnegative().default(3),
    /** Told with this many of her next replies, and only while it is this recent. */
    replies: z.number().int().nonnegative().default(6),
    keepHours: z.number().positive().default(24),
  })
  .strict();

export type AloneItem = { text: string; at: number };

const HOUR = 3_600_000;

export class AloneModule implements NimbiModule {
  readonly id = 'brain.alone';
  readonly configSection = 'alone';
  readonly provides = [];
  readonly needs = ['persona'];
  readonly wants = ['llm', 'memory', 'talk', 'voice', 'sleep'];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(opts: { now?: () => number; random?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    this.random = opts.random ?? Math.random;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(aloneConfigSchema, ctx.config, 'alone');
    const { persona, lang, settings } = ctx.services.get('persona');
    const words = persona.alone;
    const prompt = persona.texts.alone;
    if (!cfg.on || !words || !prompt) {
      ctx.log.info(`no time alone (${!cfg.on ? 'alone.on is off' : !words ? 'the persona has no [alone]' : 'the persona has no texts.alone'})`);
      return;
    }
    const now = this.now;
    const rnd = this.random;
    const log = (m: string) => ctx.log.info(m);
    const memory = () => (ctx.services.has('memory') ? ctx.services.get('memory') : null);
    const voice = (): VoiceService | null => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const inCall = () => (voice()?.channelId ?? null) !== null;
    const sleepState = () => (ctx.services.has('sleep') ? ctx.services.get('sleep').state : 'awake');

    // ---- what she did, kept: in memory.db (it is memory: it goes back with a backup, out with an export), or in
    // state.db without memory; taken over from alone.json once. Only the last keepHours are used here.
    const store = memory()?.store ?? null;
    const file = join(ctx.dataDir, 'alone.json');
    const valid = (x: unknown): x is AloneItem => typeof (x as AloneItem)?.text === 'string' && typeof (x as AloneItem)?.at === 'number';
    if (store && existsSync(file)) {
      try {
        if (!store.alone().length) for (const x of (JSON.parse(readFileSync(file, 'utf8')) as unknown[]).filter(valid)) store.addAlone(x);
        renameSync(file, `${file}.old`);
      } catch (e) {
        ctx.log.warn(`could not take over alone.json: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const recent = (all: AloneItem[]) => all.filter((x) => now() - x.at < cfg.keepHours * HOUR);
    let items: AloneItem[] = recent(store ? store.alone() : (ctx.state.adopt<unknown[]>('alone', file) ?? []).filter(valid));
    const add = (x: AloneItem) => {
      items = recent([...items, x]);
      try {
        if (store) store.addAlone(x);
        else ctx.state.set('alone', items);
      } catch (e) {
        ctx.log.warn(`cannot keep the time alone: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    // ---- whether she is alone ----
    let lastTalkAt = now();
    let doneThisStretch = false;
    const talked = () => {
      lastTalkAt = now();
      doneThisStretch = false;
    };
    ctx.bus.on('brain.heard', talked);
    ctx.bus.on('brain.said', talked);
    ctx.bus.on('text.message', talked);
    const today = () => {
      const d = new Date(now());
      // a day starts at 4 am, as the diary's
      if (d.getHours() < 4) d.setDate(d.getDate() - 1);
      d.setHours(4, 0, 0, 0);
      return d.getTime();
    };

    // ---- what she can do now: by the services there are (a tool on or off changes no text) ----
    const abilities = () => {
      const has = (a: { needs?: string }) => !a.needs || ctx.services.has(a.needs as never);
      const can = words.activities.filter(has).map((a) => a.text);
      const cannot = words.activities.filter((a) => !has(a)).map((a) => a.text);
      return { can: can.join(words.listSep) || words.none, cannot: cannot.join(words.listSep) || words.none };
    };

    // ---- writing what she did ----
    let busy = false;
    const spend = async () => {
      busy = true;
      try {
        const t = now();
        const store = memory()?.store;
        const evs = (store?.events({ limit: 30 }) ?? []).filter((e) => t - e.occurred_at < 3 * 24 * HOUR).slice(0, 5);
        const diary = (store?.diary() ?? []).slice(-2).map((d) => `- ${d.day}: ${d.text}`);
        const before = items.slice(-3).map((x) => `- ${x.text}`);
        const material = [
          fill(words.time, { now: describeNow(new Date(t), lang) }),
          evs.length ? `${words.recent}\n${evs.map((e) => `- ${e.topic}: ${e.summary}${e.feeling ? ` (${e.feeling})` : ''}`).join('\n')}` : '',
          diary.length ? `${words.diary}\n${diary.join('\n')}` : '',
          before.length ? `${words.before}\n${before.join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');
        let out = '';
        for await (const c of ctx.services.get('llm').forRole('dialogue').stream({
          system: [{ text: `${fill(prompt, abilities())}\n\n${personaTraits(persona, settings)}`, stable: true }],
          messages: [{ role: 'user', text: material }],
          maxOutputTokens: 200,
        }))
          out += c;
        const text = out.replace(/\s+/g, ' ').trim().slice(0, 160);
        if (!text) return;
        add({ text, at: now() });
        shown = 0;
        log(`time alone: "${text}"`);
      } catch (e) {
        log(`could not write the time alone: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        busy = false;
      }
    };
    const check = () => {
      if (busy || doneThisStretch || !ctx.services.has('llm')) return;
      const t = now();
      if (sleepState() !== 'awake' || inCall() || t - lastTalkAt < cfg.idleMinutes * 60_000) return;
      const done = items.filter((x) => x.at >= today()).length;
      if (done >= cfg.perDay) return;
      const yes = rnd() < cfg.chance;
      if (!yes) return;
      doneThisStretch = true;
      log(`  alone for ${Math.round((t - lastTalkAt) / 60_000)} min (${done} today): she does something`);
      void spend();
    };
    this.timer = setInterval(check, cfg.everyMinutes * 60_000);
    this.timer.unref?.();

    // ---- with her next replies: what she did (real; whether to bring it up is hers) ----
    let shown = cfg.replies;
    const note = (): string | undefined => {
      const last = items.at(-1);
      if (!last || shown >= cfg.replies || now() - last.at > cfg.keepHours * HOUR) return undefined;
      shown++;
      return fill(words.note, { did: last.text, ago: describeAgo(now() - last.at, lang) });
    };
    if (ctx.services.has('talk')) {
      const talk = ctx.services.get('talk');
      talk.addContext(() => {
        const n = note();
        return n ? { note: n } : undefined;
      });
      talk.addProactiveContext(() => {
        const n = note();
        return n ? { note: n } : undefined;
      });
    }
    // shown at start too, when it is still fresh (a restart)
    if (items.length && now() - items.at(-1)!.at < cfg.keepHours * HOUR) shown = 0;

    ctx.commands.register({
      name: 'alone',
      summary: 'what she did alone lately; now: she does something now (one model call)',
      usage: 'alone [now]',
      permission: 'control',
      run: async ({ args, out }) => {
        if (args[0] === 'now') {
          if (!ctx.services.has('llm')) return out('no language model');
          await spend();
          return out(items.at(-1) ? `done: "${items.at(-1)!.text}"` : 'nothing written');
        }
        if (!items.length) return out('nothing alone lately');
        for (const x of items) out(`${describeAgo(now() - x.at, lang)}: ${x.text}`);
        out(`alone for ${Math.round((now() - lastTalkAt) / 60_000)} min; ${items.filter((x) => x.at >= today()).length}/${cfg.perDay} today`);
      },
    });
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
