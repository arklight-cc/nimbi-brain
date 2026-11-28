import type { ModuleCatalog } from '@arklight/nimbi-kernel';
import { PersonaModule } from './personaModule.ts';
import { TalkModule } from './talk/module.ts';
import { TextTalkModule } from './textTalk.ts';
import { DmModule } from './dm.ts';
import { InitiativeModule } from './initiative.ts';
import { PresenceModule } from './presence.ts';
import { DropInModule } from './dropIn.ts';
import { SleepModule } from './sleep.ts';
import { AloneModule } from './alone.ts';
import { MoodModule } from './mood.ts';
import { MemoryModule } from './memory/module.ts';
import { RecallModule } from './memory/recallModule.ts';

export * from './dialogue/dialogue.ts';
export * from './dialogue/header.ts';
export * from './dialogue/prompt.ts';
export * from './dialogue/repeat.ts';
export * from './dialogue/sentences.ts';
export * from './alone.ts';
export * from './dm.ts';
export * from './dropIn.ts';
export * from './sleep.ts';
export * from './events.ts';
export * from './initiative.ts';
export * from './liveliness.ts';
export * from './lang.ts';
export * from './mood.ts';
export * from './persona.ts';
export * from './personaModule.ts';
export * from './presence.ts';
export * from './text.ts';
export * from './textTalk.ts';
export * from './talk/words.ts';
export * from './talk/judge.ts';
export * from './talk/talker.ts';
export * from './talk/module.ts';
export * from './memory/log.ts';
export * from './memory/module.ts';
export * from './memory/commands.ts';
export * from './memory/backup.ts';
export * from './memory/exchange.ts';
export * from './memory/sqlite.ts';
export * from './memory/store.ts';
export * from './memory/extract.ts';
export * from './memory/organize.ts';
export * from './memory/recall.ts';
export * from './memory/recallModule.ts';
export * from './memory/search.ts';
export * from './memory/vectors.ts';
export * from './memory/closeness.ts';
export * from './memory/diary.ts';
export * from './memory/self.ts';

/** The modules this package offers to `nimbi run` (the kernel's [kernel] packages). */
export const nimbiModules: ModuleCatalog = {
  'brain.persona': () => new PersonaModule(),
  'brain.talk': () => new TalkModule(),
  'brain.text': () => new TextTalkModule(),
  'brain.dm': () => new DmModule(),
  'brain.initiative': () => new InitiativeModule(),
  'brain.presence': () => new PresenceModule(),
  'brain.dropin': () => new DropInModule(),
  'brain.sleep': () => new SleepModule(),
  'brain.alone': () => new AloneModule(),
  'brain.mood': () => new MoodModule(),
  'brain.memory': () => new MemoryModule(),
  'brain.recall': () => new RecallModule(),
};
