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
  /** A short sentence synthesized once at start and thrown away, so the first reply is not slow. Empty: none. */
  warmupText: z.string().default(''),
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
      /** A day with the year: {year} {month} {day} {weekday}. Needed by memory. */
      day: z.string().optional(),
      /** Shorter days for memory: {month} {day}; with {year}; with {weekday}. */
      monthDay: z.string().optional(),
      yearMonthDay: z.string().optional(),
      monthDayWeekday: z.string().optional(),
      /** How long ago: under five minutes; {n} minutes, hours, days. */
      justNow: z.string().optional(),
      minutesAgo: z.string().optional(),
      hoursAgo: z.string().optional(),
      daysAgo: z.string().optional(),
    })
    .strict(),
  /** The marks around a speaker's name at the start of a line, for people other than the owner: "[Name]hello". */
  speaker: z.object({ open: z.string().min(1), close: z.string().min(1) }).strict(),
  /** Set phrases. */
  phrases: z
    .object({
      /** A goodbye (case ignored). */
      farewell: regex,
      /** Insisting on a goodbye ("really", "I'm going now"; case ignored): she holds them back less. */
      insist: regex.optional(),
      /** Greetings, backchannels, apologies (case ignored): what is left without them is the content. */
      smallTalk: regex,
      /** Marks not counted as content (a character class). */
      smallTalkStrip: regex,
      /** Words that may be an invitation to a call (case ignored). */
      callRequest: regex.optional(),
      /** A line that ends in a question (she waits for an answer, and soon follows it up when none comes). */
      question: regex.optional(),
      /** Pointing at something talked about before without naming it ("that thing", "the other day"). */
      vague: regex.optional(),
    })
    .strict()
    .optional(),
  /** Reading what goes into memory and checking what the memory model wrote. Needed by memory. */
  memory: z
    .object({
      /** Marks ignored when checking whether a line was said or a name is in a summary (a character class). */
      strip: regex,
      /** Words for that day only: a fact with one is a passing state. */
      todayOnly: regex,
      /** Words about what is coming: an event with one is still going on. */
      future: regex,
      /** Words about the past: a plan with one may have started earlier. */
      past: regex,
      /** A summary of something that went well or badly has one of these (not checked since 2026-12-24). */
      result: regex,
      /** Every summary says when. */
      when: regex,
      /** Ways of writing the same date word, evened out before comparing. */
      dateSame: z.array(z.tuple([z.string().min(1), z.string()])).default([]),
      /** Dates of plans the owner said: what must stay in what is remembered ({1} a group, {#1} as a number). */
      dates: z.array(z.object({ pattern: regex, parts: z.array(z.string().min(1)).min(1) }).strict()).default([]),
      /** Words matched against memories: runs of these. */
      terms: regex,
      /** Words that frame a question and say nothing about its subject (not matched). */
      stopTerms: z.array(z.string()).default([]),
      /** Kinds of memory that say nothing about what they are about: made from the event's own words instead. */
      vagueKind: regex,
      /** Taken off an activity or heading to make a kind, in order: [pattern, replacement]. */
      kindStrip: z.array(z.tuple([regex, z.string()])).default([]),
      /** List separator in what memory writes. */
      listSep: z.string(),
      /** A date asked about in a question: group 1 the month, group 2 the day. */
      askedDate: regex.optional(),
      /** Splits the heading of one of her opinions into words. */
      keySplit: regex,
      /** When a question asks about, checked in this order. month: a month number in group 1. */
      periods: z
        .object({
          twoDaysAgo: regex,
          yesterday: regex,
          today: regex,
          lastWeek: regex,
          thisWeek: regex,
          recent: regex,
          lastMonth: regex,
          thisMonth: regex,
          month: regex,
        })
        .partial()
        .strict()
        .default({}),
    })
    .strict()
    .optional(),
  /** Reading what the owner said in a call: stop words, backchannels, laughter (barge-in). Needed by the voice conversation. */
  heard: z
    .object({
      /** Removed from text before matching (after NFKC and lower case); a character class. */
      strip: regex,
      /** Katakana is matched as hiragana. */
      kanaToHiragana: z.boolean().default(false),
      /** Said at the start, she stops sooner. Matched in the evened-out text, longest first. */
      stopWords: z.array(z.string().min(1)).min(1),
      /** Meaningless openings allowed before a stop word. */
      stopLead: regex.optional(),
      /** Endings after a stop word that keep it a command. */
      stopTail: regex.optional(),
      /** An emphatic ending that is not a quote; ignored when checking for one. */
      stopEmphasis: regex.optional(),
      /** A quote that is really a strong command. */
      stopInsist: regex.optional(),
      /** Right after a stop word: it was only quoted. */
      stopQuote: regex.optional(),
      /** The whole evened-out text is one of these: a backchannel or laughter, no content. */
      backchannels: z.array(regex).min(1),
      /** Not a word (breath or noise heard as one sound), matched in the evened-out text. */
      filler: regex.optional(),
      /** Laughter written out (the whole text, case ignored). */
      laughter: regex.optional(),
      /** Sentence endings after which a longer pause comes. */
      trailingOff: z.array(z.string().min(1)).default([]),
    })
    .strict()
    .optional(),
}).strict();
export type Lang = z.output<typeof langSchema>;

/** Reads <dir>/lang.toml. Errors name the field, like config errors. */
export function loadLang(dir: string): Lang {
  const file = join(dir, 'lang.toml');
  if (!existsSync(file)) throw new Error(`no language pack at ${file}`);
  return parseSection(langSchema, parse(readFileSync(file, 'utf8')), 'lang');
}
