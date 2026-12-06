/**
 * The agreements between brain modules: their events and services. They stay inside the brain (not
 * kernel contracts): they change with the brain, and other modules have nothing to do with them.
 */
import type { Lang } from './lang.ts';
import type { LivelinessService } from './liveliness.ts';
import type { MoodService } from './mood.ts';
import type { Persona } from './persona.ts';
import type { PersonaSettings } from './personaModule.ts';

/** The loaded persona and language pack, and the owner's settings for them. */
export interface PersonaService {
  readonly persona: Persona;
  readonly lang: Lang;
  readonly settings: PersonaSettings;
  /** The character's icon file (icon.png in the persona), or null. */
  readonly icon: string | null;
}

declare module '@arklight/nimbi-kernel' {
  interface NimbiEvents {
    /** The feeling she acted in a reply took effect (when the reply is heard, not when it was written). */
    'brain.feeling': { mood: string };
    /** How hard she is to stop changed (0 to 1). feeling: the feeling that moved it; absent when set by hand. */
    'brain.mood': { value: number; before: number; feeling?: string };
  }
  interface NimbiServices {
    persona: PersonaService;
    mood: MoodService;
    liveliness: LivelinessService;
  }
}
