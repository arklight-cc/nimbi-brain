/**
 * Language packs (docs/DESIGN.md §8.1): the word material code needs for one language. Data only
 * (lang.toml), so a pack is written without code. Every LLM instruction is in the persona, not here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSection, z } from '@arklight/nimbi-kernel';
import { parse } from 'smol-toml';

const regex = z.string().refine((s) => {
  try {
    new RegExp(s, 'u');
    return true;
  } catch {
    return false;
  }
}, 'not a valid regular expression');

export const langSchema = z.object({
  /** e.g. "ja", "en". */
  code: z.string().min(1),
  sentences: z.object({
    /** Characters that end a sentence (where speech is cut into pieces). */
    end: z.string().min(1),
    /** Characters that stay with the end of a sentence (closing quotes, repeated marks). */
    trail: z.string().default(''),
    /** Characters that end a clause (for reading the first clause early). */
    clause: z.string().default(''),
    /** Characters that count as a full stop when limiting the number of sentences. */
    stops: z.string().min(1),
    /** Closing brackets kept with the last sentence when cutting. */
    closers: z.string().default(''),
    /** Ends that may still grow (a "…" is often followed by more), so the splitter waits. */
    growing: z.string().default(''),
    /** Marks that end a phrase when looking for repeated phrases and openings (see dialogue/repeat.ts). */
    phrase: z.string().min(1),
  }).strict(),
  /**
   * Turning text into something a voice can read, applied in order after the language-neutral
   * cleanup (headers, emoji, markdown). [pattern, replacement]; patterns use the u and g flags.
   */
  speakable: z.array(z.tuple([regex, z.string()])).default([]),
  /** A reply that opens with this is a stage note (such as "(listened quietly)"), not speech. */
  notePrefix: z.string().default('('),
  /** Words that show talk about time or dates (then the current time is noted). A regular expression. */
  time: regex,
  /** The current date and time as said in this language. */
  date: z
    .object({
      /** Sunday first. */
      weekdays: z.array(z.string()).length(7),
      /** {month} {day} {weekday} {hour} {minute} (minute has two digits). */
      format: z.string(),
    })
    .strict(),
  /** The marks around a speaker's name at the start of a line, for people other than the owner: "[Name]hello". */
  speaker: z.object({ open: z.string().min(1), close: z.string().min(1) }).strict(),
}).strict();
export type Lang = z.output<typeof langSchema>;

/** Reads <dir>/lang.toml. Errors name the field, like config errors. */
export function loadLang(dir: string): Lang {
  const file = join(dir, 'lang.toml');
  if (!existsSync(file)) throw new Error(`no language pack at ${file}`);
  return parseSection(langSchema, parse(readFileSync(file, 'utf8')), 'lang');
}
