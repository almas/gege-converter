/**
 * The words a reader should look at — the engine's half of the error-log loop.
 *
 * `analyze` already says how much to trust each word (`provenance`,
 * `verbForm`, `confidence`). This turns that into compact records a site can
 * log, so the words actually typed by users, weighted by how often, become the
 * review queue: `scripts/build-review-queue.mjs` reads the log, and
 * `scripts/apply-verdicts.mjs` turns a reader's answers into lexicon rows.
 * The whole loop is described in `docs/error-loop.md`.
 *
 * **Single words only, never the sentence.** A record carries the normalised
 * word and what we emitted for it, nothing else from the input, so a log of
 * these can be kept and shared without holding anyone's text. A capitalised
 * word is marked, because it is usually a name, and a site may want to drop
 * those before logging.
 *
 * Pure: reads the analysis, touches nothing.
 */

import { normalizeWord } from './normalize.js';
import type { AnalyzedToken, Provenance, VerbEndingKind } from './types.js';

/**
 * Why a word is worth a reader's time, most doubtful first.
 *
 * - `verb-guess` — a guessed stem with a verb ending; the converter's most
 *   likely silent failure (README, "Reading the output honestly").
 * - `guess` — no dictionary row; right ~6% of the time.
 * - `toli` — answered by the bulk headword tier, the least reviewed one.
 * - `narrow` — a reviewed tier answered, but a second reading came close.
 */
export type ReviewReason = 'verb-guess' | 'guess' | 'toli' | 'narrow';

export interface ReviewSignal {
  /** The word, normalised (`normalizeWord`): lowercase, homoglyphs folded. */
  word: string;
  /** What `convert` emitted for it, in romanization. */
  classical: string;
  provenance: Provenance;
  reason: ReviewReason;
  /** The winning candidate's confidence, 0–1. */
  confidence: number;
  /** Set when the word carries a verb ending. */
  verbForm?: VerbEndingKind;
  /** The word was capitalised in the input — often a name. */
  capitalized: boolean;
}

export interface ReviewSignalOptions {
  /**
   * A reviewed-tier answer whose confidence is below this is reported as
   * `narrow`. Default 0.6; set 0 to report only guesses and toli answers.
   */
  narrowBelow?: number;
}

const DEFAULT_NARROW_BELOW = 0.6;

/**
 * One record per word token that a reader should check, in input order. A
 * curated `lexicon` answer is never reported: a reader already ruled on it.
 */
export function reviewSignals(
  analyzed: readonly AnalyzedToken[],
  options: ReviewSignalOptions = {},
): ReviewSignal[] {
  const narrowBelow = options.narrowBelow ?? DEFAULT_NARROW_BELOW;
  const out: ReviewSignal[] = [];

  for (const { token, candidates, verbForm } of analyzed) {
    if (token.kind !== 'word') continue;
    const top = candidates[0];
    if (top === undefined) continue;

    let reason: ReviewReason | undefined;
    if (top.provenance === 'guess') reason = verbForm !== undefined ? 'verb-guess' : 'guess';
    else if (top.provenance === 'toli') reason = 'toli';
    else if (
      top.provenance === 'harvested' &&
      candidates.length > 1 &&
      top.confidence < narrowBelow
    ) {
      reason = 'narrow';
    }
    if (reason === undefined) continue;

    out.push({
      word: normalizeWord(token.text),
      classical: top.classical,
      provenance: top.provenance,
      reason,
      confidence: top.confidence,
      ...(verbForm !== undefined && { verbForm: verbForm.kind }),
      capitalized: /^\p{Lu}/u.test(token.text),
    });
  }

  return out;
}
