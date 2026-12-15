import { describe, expect, it } from 'vitest';
import { analyze, reviewSignals } from '../src/index.js';

describe('reviewSignals', () => {
  it('reports a guessed verb form and says why', () => {
    const [signal] = reviewSignals(analyze('хүлээгээд'));
    expect(signal).toMatchObject({
      word: 'хүлээгээд',
      provenance: 'guess',
      reason: 'verb-guess',
      verbForm: 'converb-perfective',
      capitalized: false,
    });
  });

  it('never reports a curated lexicon answer', () => {
    expect(reviewSignals(analyze('алдаа одоо хүргэе'))).toEqual([]);
  });

  it('logs the normalised word only, and marks a capital', () => {
    const signals = reviewSignals(analyze('Хүлээгээд байна.'));
    expect(signals.map((s) => s.word)).toEqual(['хүлээгээд']);
    expect(signals[0]?.capitalized).toBe(true);
  });

  it('can be limited to guesses and toli answers', () => {
    const all = reviewSignals(analyze('гэрээ хүлээгээд'));
    const strict = reviewSignals(analyze('гэрээ хүлээгээд'), { narrowBelow: 0 });
    expect(strict.every((s) => s.reason !== 'narrow')).toBe(true);
    expect(strict.length).toBeLessThanOrEqual(all.length);
  });
});
