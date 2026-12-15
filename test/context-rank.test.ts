import { describe, expect, it } from 'vitest';
import { analyze, type ContextModel, contextRanker, convert, foldScript } from '../src/index.js';

/**
 * The context ranker with hand-written models only. No weight here was
 * learned from a corpus: a trained model is data and stays out of the repo
 * (docs/context-ranker.md).
 */
const model = (weights: Record<string, number>, maxShift?: number): ContextModel => ({
  format: 'gege-context/1',
  converter: 'test',
  weights,
  ...(maxShift !== undefined && { maxShift }),
});

const readings = (text: string, m: ContextModel) =>
  analyze(text, { ranker: contextRanker(m) })[0]?.candidates.map((c) => c.classical);

describe('contextRanker', () => {
  it('ranks exactly as the frequency ranker with an empty model', () => {
    for (const text of ['хар', 'гэрээ', 'одоо', 'хүлээгээд', 'Энэ алдаа гарч байна']) {
      expect(convert(text, { ranker: contextRanker(model({})) })).toBe(convert(text));
    }
  });

  it('lets a weight lift a non-curated reading', () => {
    // гэрээ: гэр + the reflexive against the harvest's whole word `γer-e`.
    const before = readings('гэрээ', model({}));
    expect(before?.[0]).toBe('ger-iyen');
    const lifted = readings('гэрээ', model({ 'c|whole': 3 }));
    expect(lifted?.[0]).not.toBe('ger-iyen');
  });

  it('never sinks a curated lexicon reading', () => {
    // одоо `odu` is a curated row; a huge penalty on whole words cannot push
    // it down. (Lifting a rival is what the cap bounds — next test.)
    expect(readings('одоо', model({ 'c|whole': -50 }))?.[0]).toBe('odu');
    // тамхиа's top is harvested (тамхи + reflexive), so it can sink.
    expect(readings('тамхиа', model({}))?.[0]).toBe('tamaqi-ban');
    expect(readings('тамхиа', model({ 'c|reflexive': -50 }))?.[0]).not.toBe('tamaqi-ban');
  });

  it('caps how far the model may move a score', () => {
    const strong = model({ 'c|whole': 3 }, 0.01);
    expect(readings('гэрээ', strong)?.[0]).toBe('ger-iyen');
  });

  it('reads the neighbouring words', () => {
    const next = model({ 'n|байна|whole': 3 });
    expect(
      analyze('гэрээ байна', { ranker: contextRanker(next) })[0]?.candidates[0]?.classical,
    ).not.toBe('ger-iyen');
    expect(analyze('гэрээ', { ranker: contextRanker(next) })[0]?.candidates[0]?.classical).toBe(
      'ger-iyen',
    );
  });

  it('rejects a model in an unknown format', () => {
    expect(() =>
      contextRanker({ ...model({}), format: 'other' } as unknown as ContextModel),
    ).toThrow();
  });

  it('folds away style, so attached and joined spellings share a feature', () => {
    const [attached, joined] = ['гэртэй', 'гэртэй'].map((w, i) =>
      convert(w, { stylisticSuffixes: i === 0 ? 'attached' : 'joined' }),
    );
    expect(attached).not.toBe(joined);
    expect(foldScript(attached ?? '')).toBe(foldScript(joined ?? ''));
  });
});
