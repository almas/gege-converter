# The context ranker

<!-- Background doc. Not loaded into context automatically. -->

Read this before training or loading a context model, or touching
`src/context-rank.ts`.

## What it is

`frequencyRanker` scores each reading of a word on its own. `contextRanker`
keeps that score and multiplies it by learned weights for the neighbouring
words and the shape of each reading (`src/context-rank.ts` lists the six
feature families). It plugs into the existing seam:

```ts
import { convert, contextRanker } from '@gege-mn/gege-converter';
import model from './context-model.json' with { type: 'json' };

convert(text, { ranker: contextRanker(model) });
```

With no model, nothing changes: the default is still `frequencyRanker`.

## Training

```sh
pnpm run build
node scripts/train-context-model.mjs --write-shift 0.25        # → .tmp/context-model.json
node scripts/train-context-model.mjs --corpus ../gege-corpus --write-shift 0.25
```

Sources: the song-lyrics parallel corpus (download command in the header of
`scripts/eval-corpus.mjs`) and the private reader-written corpus
(`docs/parallel-corpus.md`). Sentences in `bucketOf()` 0–19 are held out and
only scored.

**Retrain after upgrading the converter.** The per-word features key on the
spellings this build emits; a model from an older build silently loses them.

## Three safety rules, and why

Measured 2026-12-15 on converter 0.8.2 + the `error-loop-and-audit` branch,
lyrics only (no private corpus on the machine):

| model | held-out sentences | reader rulings | held-out inflected words | held-out verbs |
|---|---|---|---|---|
| none | 74.45% | 173/173 | 72.4% | 72.8% |
| uncapped | 76.24% | **168/173** | 71.1% | 74.9% |
| cap 0.25, curated never sunk | **74.91%** | **173/173** | **74.6%** | **73.8%** |

All four columns are printed by `train-context-model.mjs`: buckets 0–19 for
sentences, then `convert` with and without the written model over
`test/rulings.test.ts`, `harvested-inflected.json` and `verb-gold.json`
(exact script match). The uncapped row comes from `--max-shift Infinity` and
an uncapped model.

The held-out baseline counts the reader's form as right where rule 3 maps
it. The uncapped model is the better *corpus* fit and the worse converter. The
lyrics' bichig is another converter's output, written to Inner Mongolian
convention. Trained freely, the model imports that convention: accusative
before the reflexive (толгойгоо `toluγai-yi-ban` for the reader's
`toluγai-ban`), байгалийн as `baiγal-un`. So:

1. **`maxShift` 0.25.** The model may move a reading's log score by at most
   0.25 either way. It decides close calls and leaves confident answers alone.
   0.5 already breaks four rulings.
2. **A curated reading is never sunk.** A `lexicon`-tier reading was reviewed
   by a bichig reader; the model may lift it, never push it down. Without this,
   the user-reported одоо went back to `odu-ban`.
3. **The corpus's accusative is mapped to the reader's form in training.** The
   lyrics write an accusative before a following case or the reflexive
   (цайгаа as `čai-yi-ban`); the reader does not (`čai-ban`, and толгойгоо,
   гэрээгээ, дүүгээс in the rulings). When the reference is such a reading and
   the same stem has it without the accusative, that is the target. Without
   this the capped model still turned цайгаа into `čai-yi-ban` on blogmn.net's
   test sentences. Where the Cyrillic writes the accusative itself (таныгаа,
   түүнийгээ) `tan-i-ban` stays, and the model now prefers it over the base
   ranker's genitive.

Style is folded away as well. Readings that differ only in a connector, FVS
or the V+y+i diphthong share one `r|` feature, and training sees only the
base ranker's preferred one. Attached against joined -тай is the reader's
ruling, so the model has no way to change it.

Train on reader-written text (`--corpus`) and these two rules can loosen,
because the convention is then the reader's own. Re-measure before you do.

## Credit

The lyrics model is learned from the song-lyrics parallel corpus published in
[tugstugi/mongolian-nlp](https://github.com/tugstugi/mongolian-nlp)
(`bichig2cyrillic/lyrics.txt.gz`). Thank you to its author. The repository
states no licence, so credit is courtesy, not permission: the model is used
only on blogmn.net and is not distributed with this package.

## Installing from the fork

`prepare` builds `dist/` on install, so a site can depend on a commit of the
fork directly instead of the npm release:

```json
"@gege-mn/gege-converter": "github:almas/gege-converter#<full commit sha>"
```

Pin a full SHA. npm then fetches the GitHub tarball without needing `git`,
and the model you load was trained on exactly that build. The repository's
`.npmrc` (`legacy-peer-deps`) is what lets npm's install for `prepare`
finish: without it npm crashes on vitest's peer set.

## The model is data, and it is not in this package

The weights are learned from the corpora. The lyrics repository has no
licence, and the private corpus is private, so the model is written to
`.tmp/` (gitignored) and never ships on npm. The ranker code is MIT. A site
builds or copies the model and loads it at runtime, as above.

To make the model wholly the project's own, train it only on `--corpus`:
reader-written pairs, including sentences readers correct on the site. Once
there are enough, drop the lyrics.
