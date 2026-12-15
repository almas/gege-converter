#!/usr/bin/env node
/**
 * Turn a site's word log into the next reader batch — step 2 of the
 * error-log loop (`docs/error-loop.md`).
 *
 *   node scripts/build-review-queue.mjs LOG.jsonl [LOG2.jsonl …] [--out DIR] [--n 8] [--open]
 *
 * Reads JSONL records, one per line:
 *
 *   {"kind":"auto","word":"хүлээгээд","classical":"küleged","reason":"verb-guess"}
 *   {"kind":"flag","word":"алдаа","classical":"alda-ban","note":"free text"}
 *
 * `auto` is what `reviewSignals()` emitted while converting; `flag` is a user
 * pressing "this word is wrong"; `audit` is a row
 * `scripts/audit-dictionaries.mjs --log` doubts. An `alternative` field, in
 * romanization, is offered to the reader as one of the options. Other fields are ignored, and so is a line
 * that does not parse — a log is append-only and a half-written last line is
 * normal.
 *
 * Every word is **re-analysed with the current build** before it is queued, so
 * a word fixed since it was logged drops out on its own, and a word whose top
 * reading is now a curated `lexicon` row is never asked again.
 *
 * Writes into DIR (default `.tmp/queue`, gitignored):
 *   queue.tsv          every open word, ranked: score, flags, seen, word, reading
 *   batch-NNN.json     the next `--n` words not yet asked, in build-ask format
 *   batch-NNN.html     the reader page, via scripts/build-ask.mjs
 *   asked.json         ledger of words already put in a batch
 *
 * Score is `flags × 10 + audits × 2 + seen`: one person saying "wrong" outweighs ten silent
 * conversions, and frequency breaks ties, because a fix to a frequent word is
 * worth more to readers of the site.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const TAKES_VALUE = new Set(['--out', '--n']);
const flag = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const logs = args.filter((a, i) => !a.startsWith('--') && !TAKES_VALUE.has(args[i - 1] ?? ''));
if (logs.length === 0) {
  console.error('usage: build-review-queue.mjs LOG.jsonl [...] [--out DIR] [--n 8] [--open]');
  process.exit(1);
}
const OUT = resolve(ROOT, flag('--out', '.tmp/queue'));
// build-ask.mjs refuses more than 8: a batch must be finishable in one sitting.
const N = Math.min(Number(flag('--n', 8)), 8);
const OPEN = args.includes('--open');

const { analyze, normalizeWord, lexiconIndex, toScript } = await import(
  pathToFileURL(resolve(ROOT, 'dist/index.js')).href
);

// ------------------------------------------------------------------ read logs

/** word → { seen, flags, notes:Set, reasons:Set } */
const words = new Map();
let lines = 0;
let skipped = 0;
for (const path of logs) {
  for (const line of readFileSync(resolve(path), 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    lines++;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (typeof rec?.word !== 'string' || rec.word.trim() === '') {
      skipped++;
      continue;
    }
    const word = normalizeWord(rec.word.trim());
    const w = words.get(word) ?? {
      seen: 0,
      flags: 0,
      audits: 0,
      notes: new Set(),
      reasons: new Set(),
      alternatives: new Set(),
    };
    if (rec.kind === 'flag') w.flags++;
    else if (rec.kind === 'audit') w.audits++;
    else w.seen++;
    if (rec.kind !== 'auto' && typeof rec.note === 'string' && rec.note.trim() !== '') {
      w.notes.add(rec.note.trim());
    }
    // A competing reading in romanization — a user's suggestion, or the
    // audit's other reading — is offered as an option if it renders.
    if (typeof rec.alternative === 'string' && rec.alternative.trim() !== '') {
      w.alternatives.add(rec.alternative.trim());
    }
    if (typeof rec.reason === 'string') w.reasons.add(rec.reason);
    words.set(word, w);
  }
}

// ------------------------------------------------- re-analyse with this build

const open = [];
let closed = 0;
for (const [word, w] of words) {
  const [token, ...rest] = analyze(word);
  // The tokenizer may split a word (мэдэхгүй → мэдэх үгүй); queue it whole, as
  // the reader saw it, and show what the whole thing now converts to.
  const candidates = rest.length === 0 ? (token?.candidates ?? []) : [];
  const top = candidates[0];
  if (top?.provenance === 'lexicon' || lexiconIndex.has(word)) {
    closed++;
    continue;
  }
  // Silent conversions that are no longer doubtful have been fixed meanwhile.
  if (
    w.flags === 0 &&
    w.audits === 0 &&
    top !== undefined &&
    top.provenance === 'harvested' &&
    top.confidence >= 0.6
  ) {
    closed++;
    continue;
  }
  open.push({ word, ...w, score: w.flags * 10 + w.audits * 2 + w.seen, candidates });
}
open.sort((a, b) => b.score - a.score || a.word.localeCompare(b.word));

mkdirSync(OUT, { recursive: true });
const tsv = ['score\tflags\tseen\tword\tnow\tprovenance\treasons\tnotes'];
for (const o of open) {
  const top = o.candidates[0];
  tsv.push(
    [
      o.score,
      o.flags,
      o.seen,
      o.word,
      top?.classical ?? '',
      top?.provenance ?? '',
      [...o.reasons].join(','),
      [...o.notes].join(' | ').replace(/\s+/g, ' '),
    ].join('\t'),
  );
}
writeFileSync(resolve(OUT, 'queue.tsv'), `${tsv.join('\n')}\n`);

// ------------------------------------------------------------ the next batch

const ledgerPath = resolve(OUT, 'asked.json');
const ledger = existsSync(ledgerPath)
  ? JSON.parse(readFileSync(ledgerPath, 'utf8'))
  : { batches: 0, words: {} };
const next = open.filter((o) => !(o.word in ledger.words)).slice(0, N);

console.log(`${lines} log lines (${skipped} unreadable), ${words.size} distinct words`);
console.log(
  `${closed} already settled by this build, ${open.length} open → ${resolve(OUT, 'queue.tsv')}`,
);

if (next.length === 0) {
  console.log('nothing new to ask');
  process.exit(0);
}

const number = String(ledger.batches + 1).padStart(3, '0');
const NONE = 'none of these — write it in the note';
const batch = {
  title: `Review queue ${number}`,
  intro:
    'Words typed on the site that the converter was unsure of or that a user marked wrong. ' +
    'Pick the right spelling. If none is right, pick the last option and write the correct ' +
    'reading in the note, in Cyrillic or in romanization, whichever is easier.',
  questions: next.map((o, i) => {
    const seen = new Set();
    const options = [];
    const offer = (classical) => {
      let script;
      try {
        script = toScript(classical);
      } catch {
        return;
      }
      if (seen.has(script) || options.length === 4) return;
      seen.add(script);
      options.push({ label: classical, classical });
    };
    for (const c of o.candidates) offer(c.classical);
    for (const a of o.alternatives) offer(a);
    options.push({ label: NONE });
    const why = [
      o.flags > 0 ? `marked wrong ${o.flags}×` : '',
      o.seen > 0 ? `converted ${o.seen}×` : '',
      o.audits > 0 ? 'flagged by the dictionary audit' : '',
      o.notes.size > 0 ? `notes: ${[...o.notes].slice(0, 3).join('; ')}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return {
      id: `R${i + 1}`,
      cyrillic: o.word,
      prompt: `How is ${o.word} written?`,
      options,
      note: why,
    };
  }),
};

const batchPath = resolve(OUT, `batch-${number}.json`);
writeFileSync(batchPath, `${JSON.stringify(batch, null, 2)}\n`);
for (const o of next) ledger.words[o.word] = number;
ledger.batches++;
writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);

const htmlPath = resolve(OUT, `batch-${number}.html`);
execFileSync(
  process.execPath,
  [resolve(ROOT, 'scripts/build-ask.mjs'), batchPath, htmlPath, ...(OPEN ? ['--open'] : [])],
  { stdio: 'inherit' },
);
console.log(`batch ${number}: ${next.length} words → ${htmlPath}`);
console.log(`answers back: node scripts/apply-verdicts.mjs ${batchPath} ANSWERS.txt`);
