/**
 * The persona (docs/DESIGN.md §4.1): who the character is and every LLM instruction, as data.
 *   <dir>/persona.json  everything in one file (2026-11-28, the owner: one file, the common format, for the GUI later):
 *                       the structured values (what the reply header may contain, phrase habits, short templates)
 *                       and, under "texts", the longer instruction texts by name (prompt, extract, ...).
 * Code only assembles these and reads the answers. Adding a mood or a habit is a persona change.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSection, z } from '@arklight/nimbi-kernel';
import { livelinessSchema } from './liveliness.ts';

const word = z.string().regex(/^[a-z][a-z0-9_-]*$/, 'lowercase letters, digits, _ and -');

export const personaSchema = z
  .object({
    /** The language this persona is written in (matches the language pack). */
    lang: z.string().min(1),
    /**
     * What the reply header (the bracketed line the model writes before speaking) may contain.
     * move: the delivery of the line. mood: the feeling she is acting. wait: how long until she speaks
     * first next time. act: joining or leaving a call.
     */
    header: z.object({
      moves: z.array(word).min(1),
      moods: z.array(word).min(1),
      waits: z.array(word).default([]),
      acts: z.array(word).default([]),
      defaultMove: word,
      defaultMood: word,
    }).strict(),
    /** Phrases she tends to overuse; named in the next turn's note when they repeat. */
    repeat: z
      .object({
        habits: z.array(z.string()).default([]),
        /** The note. {found} is the list of items. */
        note: z.string().default(''),
        /** One repeated phrase. {text}. */
        item: z.string().default('"{text}"'),
        /** A repeated opening. {text}. */
        opening: z.string().default('starting with "{text}"'),
      })
      .strict()
      .default({}),
    /**
     * Mood: how hard she is to stop when talked over (0 to 1). Each reply pulls it back towards base by
     * pull, then moves it by shift[the feeling she acted].
     */
    mood: z
      .object({
        base: z.number().min(0).max(1),
        pull: z.number().min(0).max(1),
        shift: z.record(z.number()).default({}),
      })
      .strict(),
    /** How lively the talk is (liveliness.ts): the weights. */
    liveliness: livelinessSchema.default({}),
    /**
     * How each move is delivered (relative: speed 1, pitch 0, intonation 1 are normal). prePauseMs: silence
     * before it. Moves not listed are read plainly.
     */
    delivery: z
      .record(
        z
          .object({
            speed: z.number().positive(),
            pitch: z.number(),
            intonation: z.number().nonnegative(),
            dynamics: z.number().nonnegative(),
            volume: z.number().nonnegative(),
            prePauseMs: z.number().nonnegative(),
          })
          .partial()
          .strict(),
      )
      .default({}),
    /** Pieces of the persona prompt (texts.prompt) that depend on settings. */
    prompt: z
      .object({
        named: z.string(),
        unnamed: z.string(),
        moveItem: z.string().default('{move} ({desc})'),
        /** Moves offered only when staying quiet is on. */
        throughMoves: z.array(word).default([]),
        moveDesc: z.record(z.string()).default({}),
        /** Appended when the owner adds instructions in the config. {extra}. */
        extra: z.string(),
        /** Heading of the traits as given to the memory model. */
        traitsHeading: z.string(),
      })
      .strict(),
    /** Speaking first when the owner is quiet (the judge's instruction is texts.speak-judge). Needed by initiative. */
    initiative: z
      .object({
        /** One conversation line for the judge: {who} {text}. */
        judgeLine: z.string(),
        judgeUser: z.string(),
        judgeSelf: z.string(),
        /** After the lines: {sec} quiet so far, {ignored} judgeIgnored when she spoke first and got no answer. */
        judgeHint: z.string(),
        judgeIgnored: z.string(),
        /** Noted when the owner's answers have been thin. */
        weakNote: z.string(),
        /** Speaking first right after a greeting: bring up something about them (with topic candidates). */
        afterGreetNote: z.string().default(''),
        /** Checking on them, when her greeting got nothing back at all (no voice): can they hear her. */
        checkNote: z.string().default(''),
        /** Checking on them after something she said got no reaction: are they listening, what did they think (no new topic). */
        checkInNote: z.string().default(''),
        /** Checking on them after her question got no answer: say it another way, or nudge (not the same words again). */
        pursueNote: z.string().default(''),
        /** Muttering to herself: a line that asks for no answer (her mood, sleepiness, what was just said). */
        mutterNote: z.string().default(''),
        /** {style}: the chosen style's text. */
        styleNote: z.string(),
        styles: z
          .array(z.object({ text: z.string(), weight: z.number().nonnegative(), weakWeight: z.number().nonnegative(), topics: z.boolean().default(false) }).strict())
          .min(1),
        /**
         * Chances (initiative.ts). When the wait is over she may speak first in two ways, each with its own chance
         * (2026-11-26, the owner): checking on them (are you listening? what did you think? can you hear me?), likelier
         * the less close they are and the longer the silence; or bringing something up (a topic), likelier the closer:
         *   check = σ(check.bias + check.closeness·stage + check.wait·(1 - e^(-quiet seconds / check.waitSec))
         *             + check.ignored·unanswered + check.unheard·[nothing at all came back after her greeting])
         *   topic = σ(bias + lively·L + closeness·stage + weak·thin answers in a row + ignored·unanswered + judge·(score/100 - 0.5))
         * One die: below check she checks; else, with topic of the rest, a topic. (score: the judge's 0 to 100.)
         * The wait: header wait × (waitBase - L) × 2^unanswered × jitter; not now, she looks again at 1.5× the silence.
         * Telling the reply the answers are thin: P = 1 - e^(-thin answers in a row / weakScale).
         */
        chance: z
          .object({
            bias: z.number().default(-0.5),
            lively: z.number().default(2),
            closeness: z.number().default(0.6),
            weak: z.number().default(-1),
            ignored: z.number().default(-0.7),
            judge: z.number().default(4),
            check: z
              .object({
                bias: z.number().default(-1.2),
                closeness: z.number().default(-0.6),
                wait: z.number().default(2),
                waitSec: z.number().positive().default(20),
                ignored: z.number().default(-1),
                unheard: z.number().default(1.5),
                /** Her last line was a question and no answer came. */
                asked: z.number().default(2),
              })
              .strict()
              .default({}),
            /**
             * Muttering to herself (asks for no answer, so no answer does not count as ignored):
             *   mutter = σ(bias + wait·(1 - e^(-quiet s / waitSec)) + lively·L + asked·[her question is waiting])
             */
            mutter: z
              .object({
                bias: z.number().default(-1.8),
                wait: z.number().default(1.5),
                waitSec: z.number().positive().default(20),
                lively: z.number().default(-1),
                asked: z.number().default(-2),
              })
              .strict()
              .default({}),
            /** Their pace: waits are at least this many times their usual time to answer (the median of the last ones). */
            pace: z.number().nonnegative().default(1.5),
            /** Silence is fine with someone close: waits × (1 + comfort·stage) (not when her question waits). */
            comfort: z.number().nonnegative().default(0.25),
            /** After her question: the wait is their usual time to answer × this, within pursueSec. */
            pursue: z.number().positive().default(2),
            /** After her question, once known: their usual time to answer her questions (from the question) × this. */
            pursueAsked: z.number().positive().default(1.2),
            /** Lines she speaks first in a row with no answer before she is quiet until they speak. */
            maxUnanswered: z.number().int().positive().default(4),
            pursueSec: z.tuple([z.number().positive(), z.number().positive()]).default([2, 10]),
            waitBase: z.number().positive().default(1.2),
            weakScale: z.number().positive().default(1.5),
          })
          .strict()
          .default({}),
      })
      .strict()
      .optional(),
    /**
     * Sleep and energy (sleep.ts, 2026-11-26, the owner). Energy is two things together, as in people: how long she
     * has been up, and her body clock (sleepier near and in her night, from her bedtime B for `hours`), lifted by fun:
     *   E = σ((fullHours - hours awake) / softHours - night.depth·N + fun·L)
     *   N = σ((d + night.lead) / night.soft) · σ((hours - d) / night.soft), d = hours since B (-12 to 12)
     * (L: how lively the talk is). She chooses when to go to bed (sleep in the header); worn out she dozes off.
     * Her bedtime moves towards when she actually fell asleep (shift.rate of the difference, at most shift.max hours a
     * night), and back towards the usual hours by shift.back hours a day: staying up late takes days to undo. A sleep
     * more than shift.window hours from her bedtime is a nap and does not move it.
     * Asleep, she answers nothing; called while asleep, she wakes with chance σ(bias + closeness·stage + calls·(times
     * called in 10 minutes - 1)), groggy, and dozes off again after dozeMinutes. Notes go with replies.
     */
    /**
     * Time alone (2026-11-28, the owner): what she did while nobody talked with her, written by the model from
     * texts.alone (only what she can do), real. note goes with the next replies: {did} {ago}.
     */
    alone: z
      .object({
        note: z.string(),
        /** Headings of the material given to texts.alone, and the time line ({now}). */
        recent: z.string().default('## recent'),
        diary: z.string().default('## diary'),
        before: z.string().default('## before'),
        time: z.string().default('{now}'),
        /**
         * What she may do alone (2026-11-28, the owner: what she can do is a matter of the tools there are, switched on
         * and off, not written in the text). One with needs counts only while that service is there; texts.alone gets
         * them as {can} and {cannot}, joined with listSep ({cannot} is none when empty).
         */
        activities: z.array(z.object({ text: z.string().min(1), needs: z.string().min(1).optional() }).strict()).default([]),
        listSep: z.string().default(', '),
        none: z.string().default('-'),
      })
      .strict()
      .optional(),
    sleep: z
      .object({
        fullHours: z.number().positive().default(16),
        softHours: z.number().positive().default(1.5),
        night: z.object({ depth: z.number().nonnegative().default(1.5), lead: z.number().default(1.5), soft: z.number().positive().default(0.8) }).strict().default({}),
        fun: z.number().nonnegative().default(1.5),
        shift: z.object({ rate: z.number().min(0).max(1).default(0.6), max: z.number().nonnegative().default(2), back: z.number().nonnegative().default(1), window: z.number().nonnegative().default(4) }).strict().default({}),
        /** Near her bedtime or very sleepy: she may go to bed (sleep at the end of the header). */
        bedNote: z.string().default(''),
        /** Minutes from going to bed to sleep: min + energy·E + stirred·(how far her mood is from its baseline, 0 to 1). */
        latency: z.object({ min: z.number().nonnegative().default(5), energy: z.number().nonnegative().default(25), stirred: z.number().nonnegative().default(20) }).strict().default({}),
        /** In bed, the chance she answers a message at first (falling to a tenth of it as sleep comes). */
        bedReply: z.number().min(0).max(1).default(0.6),
        /** With a reply from bed. */
        inBedNote: z.string().default(''),
        /** Dreams: each 90-minute cycle σ(bias + late·(cycle / cycles) + rebound·[short sleep the night before] + stirred·stirred). */
        dream: z.object({ bias: z.number().default(-2), late: z.number().default(2.5), rebound: z.number().default(1), stirred: z.number().default(1) }).strict().default({}),
        /** Remembering it: σ(bias + last·[in the last cycle] + woken·[woken by someone]). */
        recall: z.object({ bias: z.number().default(-1.5), last: z.number().default(2), woken: z.number().default(1.5) }).strict().default({}),
        /** With the first reply after waking from a dream she remembers: {dream}. */
        dreamNote: z.string().default(''),
        /** The same while groggy (dream and waking blur). */
        dreamFoggyNote: z.string().default(''),
        /** Below these: she is told she is tired / very sleepy; below exhausted she dozes off even in a call. */
        tiredAt: z.number().min(0).max(1).default(0.5),
        sleepyAt: z.number().min(0).max(1).default(0.25),
        exhaustedAt: z.number().min(0).max(1).default(0.08),
        wake: z.object({ bias: z.number().default(-3), closeness: z.number().default(0.8), calls: z.number().default(0.8) }).strict().default({}),
        dozeMinutes: z.tuple([z.number().positive(), z.number().positive()]).default([45, 75]),
        tiredNote: z.string().default(''),
        sleepyNote: z.string().default(''),
        /** With the first reply after waking: {hours} slept. */
        wokeNote: z.string().default(''),
        /** While woken and groggy. */
        groggyNote: z.string().default(''),
        /** With messages that came while she slept. */
        missedNote: z.string().default(''),
        /** Promises with the person she talks to: {plans}; each {when} {what}. */
        plansNote: z.string().default(''),
        planLine: z.string().default('{when} {what}'),
        /** The time of a promise came: {what}. */
        planNow: z.string().default(''),
      })
      .strict()
      .optional(),
    /** Joining and leaving calls. Needed by presence. */
    presence: z
      .object({
        /** With a reply after a possible goodbye, when the dice said leave: write bye in the header if it really is one. */
        byeNote: z.string(),
        /** The same, when the dice said hold them back: do not write bye this time. */
        holdNote: z.string(),
        /**
         * The chance to hold them back at a goodbye (presence.ts holdChance):
         *   P = 1 / (1 + e^-(bias + lively·L + closeness·stage + insist·[they insisted] + night·[night hours])) × decay^(times held)
         * and never more than max times in one goodbye.
         */
        hold: z
          .object({
            bias: z.number().default(-4),
            lively: z.number().default(6),
            closeness: z.number().default(0.5),
            insist: z.number().default(-1.5),
            night: z.number().default(-1),
            /** [from, to) hours (local) that count as night; from > to goes over midnight. */
            nightHours: z.tuple([z.number().min(0).max(24), z.number().min(0).max(24)]).default([1, 5]),
            decay: z.number().min(0).max(1).default(0.5),
            max: z.number().int().nonnegative().default(3),
          })
          .strict()
          .default({}),
        /**
         * Joining a call on her own (dropIn.ts, 2026-11-26). How much she wants to join someone's call:
         *   W = σ(bias + closeness·stage + missed·(1 - e^(-hours since they talked / 12)) + chat·(1 - e^(-their lines in the last hour / 5))
         *         + night·[night hours] + turnedDown·(times turned down or unanswered, halving every 6 h))
         * Each minute she asks with chance W × perMinute. She waits for an answer waitMin × (1 + stretch·stage) × (0.5 + W)
         * minutes, then asks again with chance W × 0.5^(times asked), at most askMax times.
         */
        dropIn: z
          .object({
            bias: z.number().default(-2),
            closeness: z.number().default(0.8),
            missed: z.number().default(1.5),
            chat: z.number().default(1),
            night: z.number().default(-1.5),
            turnedDown: z.number().default(-1.2),
            perMinute: z.number().min(0).max(1).default(0.15),
            waitMin: z.number().positive().default(4),
            stretch: z.number().nonnegative().default(0.5),
            askMax: z.number().int().positive().default(2),
            /** After she joins on her own and the room goes quiet: the chance she does not notice the moment, by how busy it was (× busy). */
            missMoment: z.number().min(0).max(1).default(0.6),
          })
          .strict()
          .default({}),
        /** Her turn to ask to join: {name} {place} {usual} (usualMark when it is her usual place). */
        askNote: z.string().default(''),
        /** Asking once more (no answer): {name} {place}. */
        askAgainNote: z.string().default(''),
        /** With the answer of someone she asked: {place}. */
        askedNote: z.string().default(''),
        usualMark: z.string().default(''),
      })
      .strict()
      .optional(),
    /** Talking in text (DMs, channels). The judge for one more message is texts.follow-judge. Needed by the text conversation. */
    text: z
      .object({
        dmNote: z.string(),
        /** {where}: the channel name. */
        channelNote: z.string(),
        reactionNote: z.string(),
        /** The owner may be inviting her to a call, and is in one / is not. */
        callIn: z.string(),
        callOut: z.string(),
        /** ...is in no call, but she has a usual place: ask "the usual place?" and join there to wait ({place}). */
        callUsual: z.string().default(''),
        /** A message that was only her name. */
        called: z.string(),
        /** {sec}: how long no answer. */
        followNote: z.string(),
        /** {sec}, {usual}: followUsual when their usual pace is known. */
        followHint: z.string(),
        followUsual: z.string(),
        /** With every message in text: one message is short (more can follow). */
        oneNote: z.string().default(''),
        /** With a message she starts herself (bringing something up): a little longer is fine. */
        firstNote: z.string().default(''),
        /** Near the day's limit of replies with someone other than the owner: wind the talk down, in her own way. */
        windDownNote: z.string().default(''),
        /**
         * One more message right after hers, made anew, as people write in bursts (textTalk.ts moreChance):
         *   P = 1 / (1 + e^-(bias + closeness·stage + mood·(mood - mood base))) × decay^(messages so far - 1)
         * (× goodbye after a goodbye) and no more than max messages in a row.
         */
        more: z
          .object({
            bias: z.number().default(-0.3),
            closeness: z.number().default(0.3),
            mood: z.number().default(3),
            decay: z.number().min(0).max(1).default(0.5),
            max: z.number().int().positive().default(4),
            /** After a goodbye a word or two more still comes, less often (2026-11-25, the owner). */
            goodbye: z.number().min(0).max(1).default(0.5),
            /** Her last message longer than shortChars: × e^(-(chars - shortChars) / longChars) (2026-11-27, the owner). */
            shortChars: z.number().nonnegative().default(20),
            longChars: z.number().positive().default(40),
          })
          .strict()
          .default({}),
      })
      .strict()
      .optional(),
    /** For trying her out: a long talk (about 25 s) the talk command says, to try talking over her. */
    check: z.object({ longTalk: z.array(z.string()).min(1) }).strict().optional(),
    /** Speaking first by DM: why, and how to begin (picked by code each time). Needed by the DM module. */
    dm: z
      .object({
        /** {days}: how many days without talking. */
        absent: z.string(),
        open: z.string(),
        /** {why}: absent or open; {style}: one of the styles. */
        note: z.string(),
        absentStyles: z.array(z.string()).min(1),
        openStyles: z.array(z.string()).min(1),
        /**
         * The chance to send at a check with a reason (dm.ts dmChance), the config's [dm] chance times:
         *   stage[closeness] × e^(-ignored·unanswered in a row) × (1 - e^(-hours since they last talked / hoursScale))
         */
        chance: z
          .object({
            stage: z.tuple([z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative(), z.number().nonnegative()]).default([0, 0.8, 1, 1]),
            ignored: z.number().nonnegative().default(0.7),
            hoursScale: z.number().positive().default(12),
          })
          .strict()
          .default({}),
      })
      .strict()
      .optional(),
    /** Memory. Longer instructions: texts.extract, texts.extract-feeling, texts.extract-others ({list}). Needed by memory. */
    memory: z
      .object({
        /** Names in the conversation record given to the memory model. */
        user: z.string(),
        character: z.string(),
        event: z.string(),
        interrupted: z.string(),
        backchannel: z.string(),
        /** A name or a word quoted in a list: {text}. */
        quote: z.string(),
        extract: z
          .object({
            /** {date} {facts} {self} {open} {turns}. */
            request: z.string(),
            fact: z.string(),
            open: z.string(),
            noFacts: z.string(),
            noOpen: z.string(),
            /** {problems}. */
            retry: z.string(),
            /** {topic} {problem}. */
            about: z.string(),
            /** Not used since 2026-12-24 (no longer checked); still allowed, so older personas load. */
            noActivity: z.string().optional(),
            noResult: z.string().optional(),
            noWhen: z.string(),
            futureNotOpen: z.string(),
            lostDates: z.string(),
            lostDate: z.string(),
            factUncovered: z.string(),
          })
          .strict(),
        /** Organizing: texts.same-story, texts.pick-kind, texts.assign, texts.merge. */
        organize: z
          .object({
            details: z.string(),
            feeling: z.string(),
            /** {who} {text}. */
            quote: z.string(),
            /** {event} {groups}. */
            sameStory: z.string(),
            /** {n} {events}. */
            group: z.string(),
            /** {kinds} {topic}. */
            pickKind: z.string(),
            noKinds: z.string(),
            /** {events} {groups} {kinds}. */
            assign: z.string(),
            /** {n} {kind} {events}. */
            assignGroup: z.string(),
            noGroups: z.string(),
            /** {events}. */
            merge: z.string(),
            mergeFeeling: z.string(),
          })
          .strict(),
        /** What goes with a reply. */
        recall: z
          .object({
            found: z.string(),
            /** {newer} {older}. */
            foundNewer: z.string(),
            onlyRecord: z.string(),
            dates: z.string(),
            /**
             * How long ago the recalled memory's newest part was: {ago} (2026-12-18, the owner: a talk a week old was
             * called "just now"). Optional.
             */
            foundAgo: z.string().optional(),
            heard: z.string(),
            /** {owner} {name}. */
            others: z.string(),
            ownerUnknown: z.string(),
            noDodge: z.string(),
            feeling: z.string(),
            feelingMark: z.string(),
            byDiary: z.string(),
            /** {topics}. */
            ambiguous: z.string(),
            ambiguousDiary: z.string(),
            ambiguousNoDiary: z.string(),
            none: z.string(),
            noneDiary: z.string(),
            noneNoDiary: z.string(),
            earlier: z.string(),
            earlierFeeling: z.string(),
            /** {hour} {minute} {summary} {details} {feeling}. */
            line: z.string(),
            lineDetails: z.string(),
            lineFeeling: z.string(),
            /** A recalled memory holds something someone asked to keep secret: {name} {topics}. */
            secret: z.string().default(''),
            /**
             * A line pointing at something without naming it (the language pack's vague): the headings of the last
             * vagueDays' memories, newest first, at most vagueMax (2026-11-28: such lines found the right memory in 2
             * of 6 by search). {list}; each {date} {topic}. Empty: not given.
             */
            vague: z.string().default(''),
            vagueLine: z.string().default('{date} {topic}'),
            vagueDays: z.number().positive().default(30),
            vagueMax: z.number().int().positive().default(10),
          })
          .strict(),
        /** The diary (texts.diary). */
        diary: z
          .object({
            /** {day} {record}. */
            request: z.string(),
            /** {list} {name}. */
            others: z.string(),
            /** Where a stretch of the day's record was ({place}), on days of talk in more than one place. Empty: not marked. */
            placeHead: z.string().optional(),
            placeMain: z.string().optional(),
            /** {name}: the person. */
            placeDm: z.string().optional(),
            /** {name}: the channel. */
            placeChannel: z.string().optional(),
            /** {from}. */
            title: z.string(),
            /** {day} {ago} {text}. */
            line: z.string(),
            noCalls: z.string(),
            notCalled: z.string(),
            /** {title}. */
            asked: z.string(),
            askedDays: z.string(),
            /** {month}. */
            lastMonth: z.string(),
            today: z.string(),
            yesterday: z.string(),
            twoDaysAgo: z.string(),
            /** {n}. */
            daysAgo: z.string(),
            rules: z.string(),
          })
          .strict(),
        /** Closeness (texts.closeness) and how she talks at each stage. */
        closeness: z
          .object({
            /** {name} {stage}. */
            title: z.string(),
            nameUnknown: z.string(),
            /** {name}. */
            partner: z.string(),
            partnerUnknown: z.string(),
            firstMeeting: z.string(),
            /** {days}. */
            daysSince: z.string(),
            /** {note}. */
            note: z.string(),
            /** Who they are in her eyes: {name} {profile}. Empty: not given. */
            profile: z.string().default(''),
            /** In the look back, before there is one. */
            noProfile: z.string().default(''),
            /**
             * A feeling left from the last call (2026-11-28): {linger}, still strong / a little. Empty: not given.
             * It halves every lingerHalfLifeHours.
             */
            lingerStrong: z.string().default(''),
            lingerWeak: z.string().default(''),
            lingerHalfLifeHours: z.number().positive().default(24),
            /** In the look back: the one left from before, marked strong / a little, or none. */
            lingerStrongMark: z.string().default(''),
            lingerWeakMark: z.string().default(''),
            lingerNone: z.string().default(''),
            priority: z.string(),
            /** {stage} {note} {name} {record}. */
            request: z.string(),
            noNote: z.string(),
            stages: z.array(z.object({ name: z.string().min(1), min: z.number().min(0).max(100), rule: z.string() }).strict()).min(1),
          })
          .strict(),
        /** Her own opinions said before. */
        self: z.object({ title: z.string(), item: z.string(), rule: z.string() }).strict(),
        /** Topic candidates. */
        topics: z.object({ title: z.string(), open: z.string(), openNote: z.string(), quiet: z.string() }).strict(),
      })
      .strict()
      .optional(),
    /** Short texts the dialogue puts into the conversation. */
    dialogue: z
      .object({
        fallbackLine: z.string(),
        warmup: z.string(),
        silent: z.string(),
        noUser: z.string(),
        nothingSaid: z.string(),
        cut: z.string(),
        note: z.string(),
        now: z.string(),
        turnSilence: z.string(),
        turnGreet: z.string(),
        turnArrive: z.string(),
        turnDm: z.string(),
        /** In text: her turn to ask whether she may join someone's call (the details are in the note). */
        turnAsk: z.string().default(''),
        /** In text, right after her own message: one more, or nothing. */
        turnMore: z.string().default(''),
        /** Said where a secret was about to slip out (the rest of the reply is not said). Empty: no cutting. */
        slip: z.string().default(''),
        /** Noted with her next reply when the last one was stopped at a secret ({word}). Empty: not told. */
        slipNote: z.string().default(''),
        /** With a greeting or a word on being called in: when they last talked ({ago}). Empty: not said. */
        lastTalk: z.string().default(''),
        /** The same when they have never talked. */
        firstTalk: z.string().default(''),
        ownerUnknown: z.string(),
        whoRule: z.string(),
        whoOther: z.string(),
        whoOwner: z.string(),
        /** Put into the conversation when the owner laughed (while she talked, or laughter only). */
        laughed: z.string(),
        /** Noted with the reply when they laughed while saying it. */
        laughing: z.string(),
        /**
         * Sounds she may react to (2026-11-26, the owner), by the speech model's event name (Cough, Sneeze, Cry, ...):
         * put into the conversation as their line ("(coughed)"), so she answers it as she likes.
         */
        sounds: z.record(z.string(), z.string()).default({}),
        /**
         * The chance she reacts to such a sound: σ(bias + closeness·stage + again·[she reacted to one in the last 5 minutes]).
         */
        soundChance: z
          .object({ bias: z.number().default(-0.5), closeness: z.number().default(0.6), again: z.number().default(-2.5) })
          .strict()
          .default({}),
        /**
         * Missing what was said, only while woken and groggy (2026-11-26, the owner; awake, staying quiet on purpose is
         * enough): she did not catch it, so she answers nothing and it is not in her conversation.
         */
        missChance: z.number().min(0).max(1).default(0.3),
      })
      .strict(),
  })
  .strict()
  .superRefine((p, ctx) => {
    if (!p.header.moves.includes(p.header.defaultMove)) ctx.addIssue({ code: 'custom', path: ['header', 'defaultMove'], message: 'is not one of header.moves' });
    if (!p.header.moods.includes(p.header.defaultMood)) ctx.addIssue({ code: 'custom', path: ['header', 'defaultMood'], message: 'is not one of header.moods' });
    for (const k of Object.keys(p.delivery)) if (!p.header.moves.includes(k)) ctx.addIssue({ code: 'custom', path: ['delivery', k], message: 'is not one of header.moves' });
    for (const k of Object.keys(p.mood.shift)) if (!p.header.moods.includes(k)) ctx.addIssue({ code: 'custom', path: ['mood', 'shift', k], message: 'is not one of header.moods' });
    for (const m of p.prompt.throughMoves) if (!p.header.moves.includes(m)) ctx.addIssue({ code: 'custom', path: ['prompt', 'throughMoves'], message: `"${m}" is not one of header.moves` });
  });

export type Persona = z.output<typeof personaSchema> & {
  /** Instruction texts by name (persona.json "texts"). */
  texts: Record<string, string>;
};

const textsSchema = z.record(z.string(), z.string()).default({});

/** Reads a persona folder: its persona.json. */
export function loadPersona(dir: string): Persona {
  const file = join(dir, 'persona.json');
  if (!existsSync(file)) throw new Error(`no persona at ${file}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const { texts: rawTexts, ...values } = (raw ?? {}) as Record<string, unknown>;
  const p = parseSection(personaSchema, values, 'persona');
  // a Windows checkout may have CRLF line endings; the texts must be the same everywhere
  const texts = Object.fromEntries(Object.entries(parseSection(textsSchema, rawTexts, 'persona.texts')).map(([k, v]) => [k, v.replace(/\r\n/g, '\n').trim()]));
  return { ...p, texts };
}

/** An instruction text the code needs; a clear error when the persona lacks it. */
export function textOf(p: Persona, name: string): string {
  const t = p.texts[name];
  if (t === undefined) throw new Error(`the persona has no texts.${name}`);
  return t;
}
