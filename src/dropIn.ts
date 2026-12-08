/**
 * Joining a call on her own (2026-11-26, the owner's idea). While she is in no call and people are in one, each
 * minute she weighs how much she wants to join, for the person there she is closest to: closeness, how long since
 * they talked, how much they have been chatting lately, night, and being turned down or left unanswered lately.
 * With that chance she asks them in text (a DM, or a mention in the channel where they last talked), "may I come
 * in?", the usual place said as such. She waits for the answer longer the closer they are and the more she
 * wants to; then she may ask once more; no answer or a no counts against the next time.
 * A yes is answered by the text conversation, which joins; then she listens first (presence).
 */
import { parseSection, z, type ModuleContext, type NimbiModule, type TextAuthor, type TextPlace, type VoiceService } from '@arklight/nimbi-kernel';
import { sigmoid } from './liveliness.ts';
import type { Persona } from './persona.ts';
import { inHours } from './presence.ts';

export const dropInConfigSchema = z
  .object({
    /** Asks to join people's calls on her own. */
    on: z.boolean().default(true),
    /** How often she weighs it (seconds). */
    everySec: z.number().int().positive().default(60),
    /** Only the owner's calls (others' calls too when false). */
    ownerOnly: z.boolean().default(false),
  })
  .strict();
export type DropInConfig = z.output<typeof dropInConfigSchema>;

type Weights = NonNullable<Persona['presence']>['dropIn'];
const HOUR = 3_600_000;

/** How much she wants to join someone's call (0 to 1). hours: since they talked (null: never); chat: their lines in the last hour. */
export function wantToJoin(w: Weights, o: { stage: number; hours: number | null; chat: number; night: boolean; turnedDown: number }): number {
  const missed = 1 - Math.exp(-(o.hours ?? 24) / 12);
  const chatted = 1 - Math.exp(-o.chat / 5);
  return sigmoid(w.bias + w.closeness * o.stage + w.missed * missed + w.chat * chatted + (o.night ? w.night : 0) + w.turnedDown * o.turnedDown);
}

/** How long she waits for an answer (ms): longer the closer they are and the more she wants to. */
export const askWaitMs = (w: Weights, stage: number, want: number) => w.waitMin * (1 + w.stretch * stage) * (0.5 + want) * 60_000;

export class DropInModule implements NimbiModule {
  readonly id = 'brain.dropin';
  readonly configSection = 'dropIn';
  readonly provides = [];
  readonly wants = ['persona', 'textAsk', 'voice', 'memory', 'presence'];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(opts: { random?: () => number; now?: () => number } = {}) {
    this.random = opts.random ?? Math.random;
    this.now = opts.now ?? Date.now;
  }

  async start(ctx: ModuleContext): Promise<void> {
    const cfg = parseSection(dropInConfigSchema, ctx.config, 'dropIn');
    if (!ctx.services.has('textAsk')) {
      ctx.log.info('not joining calls on her own: no text conversation (textAsk)');
      return;
    }
    const { persona } = ctx.services.get('persona');
    const pr = persona.presence;
    if (!cfg.on || !pr?.askNote) {
      ctx.log.info(`not joining calls on her own (${!cfg.on ? 'dropIn.on is off' : 'the persona has no askNote'})`);
      return;
    }
    const w = pr.dropIn;
    const ask = ctx.services.get('textAsk');
    const voice = (): VoiceService | null => (ctx.services.has('voice') ? ctx.services.get('voice') : null);
    const memory = () => (ctx.services.has('memory') ? ctx.services.get('memory') : null);
    const presence = () => (ctx.services.has('presence') ? ctx.services.get('presence') : null);
    const log = (m: string) => ctx.log.info(m);
    const now = this.now;
    const rnd = this.random;

    /** Times she was turned down or left unanswered; each counts half after every 6 hours. */
    let downs: number[] = [];
    const turnedDown = () => downs.reduce((n, t) => n + 0.5 ** ((now() - t) / (6 * HOUR)), 0);
    type Pending = { person: TextAuthor; channelId: string; name: string; usual: boolean; via: TextPlace; at: number; asks: number; want: number; stage: number };
    let pending: Pending | null = null;

    /** Everything she weighs for one person in a call. */
    const weigh = (p: { id: string; name: string; owner: boolean }) => {
      const m = memory();
      const key = p.owner ? (m?.settings.ownerId ?? 'owner') : p.id;
      const stage = m?.stageIndex(p.owner ? undefined : p.id) ?? (p.owner ? 2 : 0);
      const last = m?.log?.lastSpokeBefore(key, now(), p.owner) ?? null;
      const hours = last === null ? null : (now() - last) / HOUR;
      const chat = m?.log?.spokeSince(key, now() - HOUR) ?? 0;
      const night = inHours(new Date(now()).getHours(), pr.hold.nightHours);
      const want = wantToJoin(w, { stage, hours, chat, night, turnedDown: turnedDown() });
      return { key, stage, hours, chat, night, want };
    };
    /** Where to ask: in the channel where they last talked (within two hours), half the time; else by DM. */
    const whereToAsk = (p: { id: string; owner: boolean }, key: string): TextPlace => {
      const m = memory();
      const place = m?.log?.lastPlaceOf(key) ?? null;
      const recent = (m?.log?.lastSpokeBefore(key, now() + 1, p.owner) ?? 0) > now() - 2 * HOUR;
      if (place?.startsWith('ch:') && recent && rnd() < 0.5) return { kind: 'channel', channelId: place.slice(3), name: m?.names()[place] ?? place.slice(3) };
      return p.owner ? { kind: 'dm' } : { kind: 'dm', userId: p.id };
    };
    const describe = (o: ReturnType<typeof weigh>) =>
      `closeness ${o.stage}, ${o.hours === null ? 'never talked' : `talked ${o.hours.toFixed(1)} h ago`}, ${o.chat} lines in the last hour${o.night ? ', night' : ''}, turned down ${turnedDown().toFixed(1)} -> wants ${Math.round(o.want * 100)}%`;

    const sleep = () => (ctx.services.has('sleep') ? ctx.services.get('sleep') : null);
    const check = async () => {
      const v = voice();
      if (!v || v.channelId !== null || sleep()?.away) {
        pending = null;
        return;
      }
      if (pending) {
        const p = pending;
        // they left the call: nothing to join
        if (!v.calls().some((c) => c.channelId === p.channelId && c.people.some((x) => x.id === p.person.id))) {
          log(`  ${p.person.name || 'the owner'} left the call she asked about`);
          pending = null;
          return;
        }
        if (now() - p.at < askWaitMs(w, p.stage, p.want)) return;
        const again = p.asks < w.askMax ? p.want * 0.5 ** p.asks : 0;
        if (rnd() < again) {
          log(`  no answer from ${p.person.name || 'the owner'} for ${Math.round((now() - p.at) / 60_000)} min; asking again (${Math.round(again * 100)}%)`);
          if (await ask.askToJoin(p.person, { channelId: p.channelId, name: p.name, usual: p.usual }, p.via, { again: true })) {
            p.asks++;
            p.at = now();
          }
          return;
        }
        log(`  no answer from ${p.person.name || 'the owner'}; giving up for now (again was ${Math.round(again * 100)}%)`);
        downs.push(now());
        pending = null;
        return;
      }
      const usual = presence()?.usualPlace() ?? null;
      let best: { call: { channelId: string; name: string }; person: { id: string; name: string; owner: boolean }; o: ReturnType<typeof weigh> } | null = null;
      for (const call of v.calls())
        for (const person of call.people) {
          if (cfg.ownerOnly && !person.owner) continue;
          const o = weigh(person);
          if (!best || o.want > best.o.want) best = { call, person, o };
        }
      if (!best) return;
      // tired, she wants to join less (asleep: not at all, above)
      const chance = best.o.want * w.perMinute * (sleep()?.energy() ?? 1);
      if (rnd() >= chance) return;
      const via = whereToAsk(best.person, best.o.key);
      const person: TextAuthor = { id: best.person.id, name: best.person.owner ? '' : best.person.name, owner: best.person.owner };
      const isUsual = usual?.channelId === best.call.channelId;
      log(`wants to join ${best.call.name}${isUsual ? ' (her usual place)' : ''}, where ${best.person.owner ? 'the owner' : best.person.name} is: ${describe(best.o)}; asking (${Math.round(chance * 100)}% this minute)`);
      if (await ask.askToJoin(person, { channelId: best.call.channelId, name: best.call.name, usual: isUsual }, via)) {
        pending = { person, channelId: best.call.channelId, name: best.call.name, usual: isUsual, via, at: now(), asks: 1, want: best.o.want, stage: best.o.stage };
      }
    };

    ctx.bus.on('brain.join-answer', ({ joined }) => {
      if (!joined) downs.push(now());
      pending = null;
    });
    ctx.bus.on('voice.joined', () => {
      pending = null;
    });
    let running = false;
    this.timer = setInterval(() => {
      if (running) return;
      running = true;
      void check()
        .catch((e: unknown) => log(`  could not weigh joining: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          running = false;
        });
    }, cfg.everySec * 1000);
    this.timer.unref?.();

    ctx.commands.register({
      name: 'dropin',
      summary: 'show how much she wants to join the calls people are in now',
      permission: 'observe',
      run: ({ out }) => {
        const calls = voice()?.calls() ?? [];
        if (!calls.length) return out('nobody is in a call');
        for (const call of calls) for (const p of call.people) out(`${call.name}: ${p.owner ? 'owner' : p.name}: ${describe(weigh(p))}`);
        if (pending) out(`asked ${pending.person.owner ? 'the owner' : pending.person.name} ${Math.round((now() - pending.at) / 60_000)} min ago (${pending.asks} time(s)); waits ${Math.round(askWaitMs(w, pending.stage, pending.want) / 60_000)} min`);
        downs = downs.filter((t) => now() - t < 48 * HOUR);
      },
    });
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
