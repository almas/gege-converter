/**
 * A ranker that reads the neighbouring words — stage 7 with context.
 *
 * `frequencyRanker` scores each reading alone, so it cannot tell гэрээ
 * "contract" from гэр + reflexive, or бодлоо the past tense from бодол + the
 * reflexive. This one keeps that score and multiplies it by learned weights
 * for a handful of context features:
 *
 *   c|class            how often this shape of reading wins at all
 *   r|word|reading     which reading of this exact word wins in text (keyed
 *                      on `foldScript`, so style variants share it)
 *   p|prev|class       the word before, against the reading's shape
 *   n|next|class       the word after (a following байна favours a verb form)
 *   pk|shape|class     the previous word's shape: a verb ending kind, a
 *   nk|shape|class     plain word, or # for a sentence edge — and the next's
 *
 * A reading's **class** is its shape, not its spelling: `whole` for an
 * unsegmented word, the suffix categories for a segmented one
 * (`dative-locative+reflexive`), `verb:<kind>` for a verb-table reading.
 *
 * ## The weights are data, and they are not in this package
 *
 * `scripts/train-context-model.mjs` learns them from parallel text and writes
 * a JSON model; a site loads that file and passes `contextRanker(model)` as
 * `ConvertOptions.ranker`. The package ships the code and no model, so nothing
 * learned from a private or unlicensed corpus is distributed with it
 * (`docs/context-ranker.md`).
 *
 * A model is tied to the converter build that trained it: the `r|` features
 * key on the romanization this build emits. Retrain after upgrading.
 */

import { normalizeWord } from './normalize.js';
import { frequencyRanker } from './rank.js';
import type { Candidate, RankContext, Ranker } from './types.js';
import { verbEnding } from './verb.js';

export interface ContextModel {
  /** Always `gege-context/1` for this layout. */
  format: 'gege-context/1';
  /** The converter version the model was trained against. */
  converter: string;
  /** Feature → weight, in natural-log units added to the base score's log. */
  weights: Readonly<Record<string, number>>;
  /**
   * The most the model may move one reading's log score, either way. The
   * model is for close calls: a confident answer — usually a curated row a
   * reader ruled on — must not be overturned by text written to another
   * convention. Chosen at training time; see `docs/context-ranker.md`.
   */
  maxShift?: number;
}

/**
 * The spelling with everything a style or convention choice changes taken
 * out: suffix connectors, FVS, spaces, and the V+y+i diphthong. Readings that
 * fold alike differ only in style (attached or joined -тай), so they share
 * their `r|` feature and the model can never choose between them — that
 * choice is the reader's (`stylisticSuffixes`).
 */
export const foldScript = (script: string): string =>
  script.replace(/[\u180B-\u180F\u202F ]/g, '').replaceAll('\u1836\u1822', '\u1822');

/** The word token `step` places away from `context.index`, or `#` at an edge. */
function neighbour(context: RankContext, step: -1 | 1): string {
  for (let i = context.index + step; i >= 0 && i < context.tokens.length; i += step) {
    const token = context.tokens[i];
    if (token === undefined) break;
    if (token.kind === 'space') continue;
    return token.kind === 'word' ? normalizeWord(token.text) : '#';
  }
  return '#';
}

/** A neighbour's coarse shape: its verb ending kind, `w` for a word, `#` for an edge. */
const shapeOf = (word: string): string => (word === '#' ? '#' : (verbEnding(word)?.kind ?? 'w'));

/** The reading's shape — what the context features are conditioned on. */
export function readingClass(candidate: Candidate, word: string): string {
  const { stem, suffixes } = candidate.segmentation;
  if (suffixes.length > 0) return suffixes.map((s) => s.category).join('+');
  // A verb-table reading carries the verb stem and no nominal suffixes.
  if (stem !== word) return `verb:${verbEnding(word)?.kind ?? 'other'}`;
  return 'whole';
}

/** The feature keys for one candidate in its context. Exported for training. */
export function contextFeatures(candidate: Candidate, context: RankContext): string[] {
  const word = normalizeWord(context.tokens[context.index]?.text ?? '');
  const cls = readingClass(candidate, word);
  const prev = neighbour(context, -1);
  const next = neighbour(context, 1);
  return [
    `c|${cls}`,
    `r|${word}|${foldScript(candidate.script)}`,
    `p|${prev}|${cls}`,
    `n|${next}|${cls}`,
    `pk|${shapeOf(prev)}|${cls}`,
    `nk|${shapeOf(next)}|${cls}`,
  ];
}

/**
 * Wrap `base` (the frequency ranker by default) with a trained model. A
 * feature the model has no weight for counts zero, so an empty model ranks
 * exactly as `base` does.
 */
export function contextRanker(model: ContextModel, base: Ranker = frequencyRanker): Ranker {
  if (model.format !== 'gege-context/1') {
    throw new Error(`unknown context model format: ${String(model.format)}`);
  }
  const { weights } = model;
  const cap = model.maxShift ?? Number.POSITIVE_INFINITY;
  return {
    name: `context(${base.name})`,
    score(candidate, context) {
      let sum = 0;
      for (const f of contextFeatures(candidate, context)) sum += weights[f] ?? 0;
      // A curated reading was reviewed by a bichig reader; a model trained on
      // text written to some other convention may lift it, never sink it.
      const floor = candidate.provenance === 'lexicon' ? 0 : -cap;
      return base.score(candidate, context) * Math.exp(Math.max(floor, Math.min(cap, sum)));
    },
  };
}
