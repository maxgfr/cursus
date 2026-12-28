/**
 * How the student wants the cards an AI writes: the form of the answers, and their own instructions. Synced
 * preferences, read by everything that writes or rewrites a card.
 */
import type { CardAnswers, Prefs } from '../contracts/workspace'

/** Longest instructions kept: they go out with every call. */
export const MAX_CARD_INSTRUCTIONS = 2000

export interface CardWriting {
  answers: CardAnswers
  /** The student's own words, trimmed; empty when there are none. */
  instructions: string
}

export const DEFAULT_CARD_WRITING: CardWriting = { answers: 'short', instructions: '' }

/** The preferences as this version reads them: a value it does not know (another version's) is the default. */
export function cardWritingOf(prefs: { get<K extends keyof Prefs>(k: K): Prefs[K] }): CardWriting {
  const instructions: unknown = prefs.get('cardInstructions')
  return {
    answers: prefs.get('cardAnswers') === 'bullets' ? 'bullets' : 'short',
    instructions: typeof instructions === 'string' ? instructions.trim().slice(0, MAX_CARD_INSTRUCTIONS) : '',
  }
}

/** The form an answer takes, as the prompts say it. */
export function answerRule(writing: CardWriting): string {
  return writing.answers === 'bullets'
    ? 'Write every answer as a Markdown bullet list: one point per line, each line starting with "- ", a few words ' +
        'per point, nothing before or after the list. Several related facts may share one card, as its points.'
    : 'Answers are short.'
}

/** What a fill-in-the-blank text looks like when the student works with bullet points. */
export const CLOZE_BULLETS =
  'A "cloze" text is a list too: a short line naming the subject, a blank line, then the points as "- " lines with ' +
  'the key terms hidden as {{c1::term}}.'

/** The student's own instructions, last so that they win over the form asked for above; none, no line. */
export function instructionRules(writing: CardWriting): string[] {
  if (writing.instructions === '') return []
  return [
    'The student gave their own instructions on how to write their cards. Follow them, over the rules above on form ' +
      'and length; they never change the fields to fill in, nor allow anything the material does not say:',
    writing.instructions,
  ]
}

/** The marks models and slides write points with, other than Markdown's. */
const POINT = /^(\s*)[•◦▪‣●○∙·–—]\s+/gm

/** An answer as asked: points marked with a sign Markdown does not know become a real list. */
export function writtenAnswer(text: string, writing: CardWriting): string {
  return writing.answers === 'bullets' ? text.replace(POINT, '$1- ') : text
}
