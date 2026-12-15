# The error-log loop

<!-- Background doc. Not loaded into context automatically. -->

Read this when wiring a site to the converter, or when turning user reports
into data.

The converter's measured gap is **data, not design**: given a correct stem it
is right 95.4% of the time (`node scripts/eval.mjs`, ORACLE line), and it emits
the right answer 70.8% of the time. Each missing or wrong row is a small, local
fix. This loop finds those rows in the order users actually hit them.

```
site converts text ─► reviewSignals() ─► log (JSONL, words only)
user marks a word wrong ───────────────► log
                                           │
        node scripts/build-review-queue.mjs LOG.jsonl
                                           │  re-analysed with this build;
                                           ▼  fixed words drop out
                         .tmp/queue/batch-NNN.html  (≤ 8 words, build-ask)
                                           │  a reader picks, copies answers
        node scripts/apply-verdicts.mjs batch-NNN.json answers.txt --write
                                           │
             lexicon row + rulings test │ it.todo for inflected forms
```

## 1. The site logs words, never sentences

The parallel corpus is private and this package is public (CLAUDE.md). A log
of whole sentences would be a second private corpus, so the log holds single
words and what we emitted for them.

```ts
import { analyze, convert, reviewSignals } from '@gege-mn/gege-converter';

const analyzed = analyze(text);
const output = convert(text); // or build it from `analyzed`

for (const s of reviewSignals(analyzed)) {
  if (s.capitalized) continue; // usually a name; drop unless names are wanted
  log({ kind: 'auto', word: s.word, classical: s.classical, reason: s.reason });
}
```

A "this word is wrong" button on each output word:

```ts
log({ kind: 'flag', word, classical: shownReading, note: optionalUserText });
```

`log` is the site's own: append one JSON object per line to a file, or a table
dumped to JSONL. `ts` and anything else may be added; the queue ignores it.

`reason` is, most doubtful first: `verb-guess`, `guess`, `toli`, `narrow`
(a reviewed tier won, but a second reading came within `narrowBelow`, default
0.6). A curated `lexicon` answer is never reported.

## 2. Build a batch

```sh
pnpm run build
node scripts/build-review-queue.mjs logs/*.jsonl --open
```

Writes `.tmp/queue/queue.tsv` (every open word, ranked by
`flags × 10 + times seen`) and the next batch of at most 8 words not yet
asked, as `batch-NNN.json` and the reader page `batch-NNN.html`. Batches stay
small on purpose; see `scripts/build-ask.mjs` for why. `asked.json` records
which words went into which batch.

## 3. Apply the answers

The reader copies the answer block from the page into a file:

```sh
node scripts/apply-verdicts.mjs .tmp/queue/batch-001.json answers.txt          # dry run
node scripts/apply-verdicts.mjs .tmp/queue/batch-001.json answers.txt --write
pnpm run build && pnpm test && node scripts/eval.mjs
```

Each answer lands in exactly one place:

| the answer | becomes |
|---|---|
| already what we emit | a `same()` test in `test/rulings.test.ts` |
| an uninflected word | a `lexicon` row and a `same()` test |
| an inflected form (suffix after MVS, or a verb ending) | an `it.todo` — the fix is a stem row or a rule, never the form itself |
| skipped, a non-romanized note, or a clash with a lexicon row | printed for a hand, not written |

A new `same()` test that fails after `--write` means a lexicon row was added
but another reading still outranks it: a ranking problem, and worth a look.

Then the review loop as usual (`.claude/rules/review-loop.md`): spot-check the
diff before a release.
