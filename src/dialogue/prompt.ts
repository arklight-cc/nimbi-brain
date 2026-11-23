import { textOf, type Persona } from '../persona.ts';
import { fill } from '../text.ts';

/** The owner's settings that shape the persona prompt (from the config, not the persona). */
export type PromptSettings = {
  /** The character's name. Empty: she has none yet. */
  name: string;
  /** What she calls the owner. Empty: no name is used. */
  userName: string;
  /** The owner's own additions to the instructions. */
  extraPrompt: string;
  /** Staying quiet (backchannel only, or silent) may be chosen. */
  through: boolean;
};

/**
 * The persona prompt (system[0]). The same text every time, so the endpoint's prefix cache works;
 * what changes every turn (the time) goes after the last message instead.
 */
export function personaPrompt(p: Persona, s: PromptSettings, o: { proactive?: boolean } = {}): string {
  const pr = p.prompt;
  const moves = p.header.moves
    .filter((m) => s.through || !pr.throughMoves.includes(m))
    .map((m) => fill(pr.moveItem, { move: m, desc: pr.moveDesc[m] ?? '' }))
    .join(' ');
  const parts = [
    fill(textOf(p, 'prompt'), {
      nameLine: s.name ? fill(pr.named, { name: s.name }) : pr.unnamed,
      partnerLine: s.userName ? fill(pr.partner, { userName: s.userName }) : pr.partnerUnknown,
      traits: textOf(p, 'traits'),
      moves,
      moods: p.header.moods.join(' '),
    }),
  ];
  if (s.through) parts.push(textOf(p, 'through'));
  if (o.proactive) parts.push(textOf(p, 'proactive'));
  if (s.extraPrompt.trim()) parts.push(fill(pr.extra, { extra: s.extraPrompt.trim() }));
  return parts.join('\n\n');
}

/** Only the character, for the model that writes her feelings into memory. Includes the owner's additions. */
export function personaTraits(p: Persona, s: Pick<PromptSettings, 'extraPrompt'>): string {
  const t = `${p.prompt.traitsHeading}\n${textOf(p, 'traits')}`;
  return s.extraPrompt.trim() ? `${t}\n\n${fill(p.prompt.extra, { extra: s.extraPrompt.trim() })}` : t;
}
