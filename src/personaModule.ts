import { join } from 'node:path';
import { parseSection, z, type ModuleContext, type NimbiModule } from '@arklight/nimbi-kernel';
import type { PersonaService } from './events.ts';
import { loadLang } from './lang.ts';
import { loadPersona } from './persona.ts';

/** [persona]: which persona and language pack, and the owner's own settings. */
export const personaConfigSchema = z.object({
  /** The persona folder (one language of a persona repository). */
  dir: z.string().default(join('..', 'nimbi-persona-default', 'en')),
  /** The language pack folder. */
  langDir: z.string().default(join('..', 'nimbi-lang-en')),
  /** The character's name. Empty: she has none yet (and says so when asked). */
  name: z.string().default(''),
  /** What she calls the owner. Empty: no name is used. */
  userName: z.string().default(''),
  /** The owner's own additions to her instructions. */
  extraPrompt: z.string().default(''),
});
export type PersonaSettings = z.output<typeof personaConfigSchema>;

/** Loads the persona and the language pack once and provides them as `persona` to the other brain modules. */
export class PersonaModule implements NimbiModule {
  readonly id = 'brain.persona';
  readonly configSection = 'persona';
  readonly provides = ['persona'];
  readonly needs = [];

  async start(ctx: ModuleContext): Promise<void> {
    const settings = parseSection(personaConfigSchema, ctx.config, 'persona');
    const persona = loadPersona(settings.dir);
    const lang = loadLang(settings.langDir);
    if (persona.lang !== lang.code) throw new Error(`the persona is written in "${persona.lang}" but the language pack is "${lang.code}"`);
    const service: PersonaService = { persona, lang, settings };
    ctx.services.provide('persona', service);
    ctx.log.info(`persona: ${settings.dir} (${persona.lang})`);
  }

  async stop(): Promise<void> {}
}
