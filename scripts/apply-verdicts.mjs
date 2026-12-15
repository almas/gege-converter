#!/usr/bin/env node
/**
 * Turn a reader's answers to a review-queue batch into lexicon rows and
 * rulings tests — step 3 of the error-log loop (`docs/error-loop.md`).
 *
 *   node scripts/apply-verdicts.mjs BATCH.json ANSWERS.txt [--date YYYY-MM-DD] [--write]
 *
 * ANSWERS.txt is the block the reader copies from the batch page:
 *
 *   REVIEW QUEUE 001
 *   R1 (тамхиа): none of these — write it in the note — NOTE: tamaki-ban
 *   R2 (хүлээгээд): küliyeged
 *
 * **Dry run unless `--write`.** It prints what it would change first, because
 * a lexicon row outranks every bulk tier and is the highest-trust data here.
 *
 * Each answer lands in exactly one place, decided by what the pipeline does
 * with it:
 *
 *   already right   the build already emits it → a `same()` line in
 *                   test/rulings.test.ts locks it in, nothing else.
 *   a stem          the word is uninflected (no MVS except a final chachlag)
 *                   → a `lexicon` row in src/data/lexicon.ts **and** a
 *                   `same()` line.
 *   inflected       the answer carries a suffix after MVS, or the word has a
 *                   verb ending (`verbEnding`) → an `it.todo` in
 *                   test/rulings.test.ts, never a lexicon row. Storing an
 *                   inflected form as a stem hides that the pipeline cannot
 *                   derive it (docs/harvest.md); the fix is a stem or a rule.
 *   needs a hand    "none of these" with a note that is not romanization, a
 *                   skipped question, or a word whose lexicon row says
 *                   otherwise. Printed, never written.
 *
 * Rulings outrank everything else in this repo (CLAUDE.md, "Authority"), so
 * an answer that contradicts an existing lexicon row is reported, not applied.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const TAKES_VALUE = new Set(['--date']);
const [batchPath, answersPath] = args.filter(
  (a, i) => !a.startsWith('--') && !TAKES_VALUE.has(args[i - 1] ?? ''),
);
if (batchPath === undefined || answersPath === undefined) {
  console.error('usage: apply-verdicts.mjs BATCH.json ANSWERS.txt [--date YYYY-MM-DD] [--write]');
  process.exit(1);
}
const dateAt = args.indexOf('--date');
const DATE = dateAt >= 0 ? args[dateAt + 1] : new Date().toISOString().slice(0, 10);
const WRITE = args.includes('--write');

const { convert, toScript, lexiconIndex, verbEnding } = await import(
  pathToFileURL(resolve(ROOT, 'dist/index.js')).href
);

const batch = JSON.parse(readFileSync(resolve(batchPath), 'utf8'));
const byId = new Map(batch.questions.map((q) => [q.id, q]));

// ------------------------------------------------------------------- parse

/** `R1 (word): choice — NOTE: text`, as build-ask.mjs writes it. */
const LINE = /^(\S+) \((.*?)\): (.*?)(?: — NOTE: (.*))?$/;
const answers = [];
for (const line of readFileSync(resolve(answersPath), 'utf8').split('\n')) {
  const m = LINE.exec(line.trim());
  if (m === null) continue;
  const [, id, , choice, note] = m;
  const q = byId.get(id);
  if (q === undefined) {
    console.warn(`! ${id}: not a question in ${batchPath}`);
    continue;
  }
  answers.push({ q, choice: choice.trim(), note: note?.trim() });
}

/** A note is usable as an answer only if it is pure romanization that renders. */
function romanized(text) {
  if (text === undefined || !/^[a-zA-Zγǰšččüöēāī\-.1-4 ]+$/u.test(text)) return undefined;
  try {
    toScript(text);
    return text;
  } catch {
    return undefined;
  }
}

/** An MVS anywhere but before a single final a/e means a suffix is attached. */
const isInflected = (classical) => /-/.test(classical.replace(/-[ae]$/, ''));

// ------------------------------------------------------------------ decide

const plan = { already: [], stems: [], inflected: [], hand: [] };
for (const { q, choice, note } of answers) {
  const word = q.cyrillic;
  const option = q.options.find((o) => o.label === choice);
  const classical = option?.classical ?? romanized(note);
  if (classical === undefined) {
    plan.hand.push({ word, why: choice === '(skipped)' ? 'skipped' : `note: ${note ?? '(none)'}` });
    continue;
  }
  if (convert(word) === toScript(classical)) {
    plan.already.push({ word, classical });
    continue;
  }
  // A verb form carries no MVS (хүлээгээд `küliyeged`) and is just as
  // inflected: the fix is the infinitive row, which serves every form.
  const verb = verbEnding(word);
  if (isInflected(classical) || verb !== undefined) {
    plan.inflected.push({ word, classical, verb: verb?.kind });
    continue;
  }
  const existing = lexiconIndex.get(word);
  if (existing !== undefined) {
    plan.hand.push({
      word,
      why: `lexicon already has ${existing.map((e) => e.classical).join(', ')}; answer was ${classical}`,
    });
    continue;
  }
  plan.stems.push({ word, classical, note });
}

const show = (title, rows, fmt) => {
  if (rows.length === 0) return;
  console.log(`\n${title} (${rows.length})`);
  for (const r of rows) console.log(`  ${fmt(r)}`);
};
show('already right — lock in with a test', plan.already, (r) => `${r.word} = ${r.classical}`);
show('new lexicon rows', plan.stems, (r) => `${r.word} = ${r.classical}`);
show(
  'inflected — recorded as it.todo',
  plan.inflected,
  (r) =>
    `${r.word} → ${r.classical}` +
    (r.verb ? `   (${r.verb}: add the verb's -х infinitive row instead of this form)` : ''),
);
show('needs a hand — not written', plan.hand, (r) => `${r.word}: ${r.why}`);

if (!WRITE) {
  console.log('\ndry run. Re-run with --write to apply.');
  process.exit(0);
}

// ------------------------------------------------------------------- write

const q1 = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;

if (plan.stems.length > 0) {
  const path = resolve(ROOT, 'src/data/lexicon.ts');
  const src = readFileSync(path, 'utf8');
  const start = src.indexOf('export const lexicon');
  const end = src.indexOf('\n];\n', start);
  if (start < 0 || end < 0) throw new Error('cannot find the end of the lexicon array');
  const rows = plan.stems
    .map((r) => `  { cyrillic: ${q1(r.word)}, classical: ${q1(r.classical)}, freq: 1 },`)
    .join('\n');
  const block = `\n  // Reader verdicts, review queue (${batch.title}), ${DATE}.\n${rows}`;
  writeFileSync(path, src.slice(0, end) + block + src.slice(end));
}

const tested = [...plan.already, ...plan.stems];
if (tested.length > 0 || plan.inflected.length > 0) {
  const path = resolve(ROOT, 'test/rulings.test.ts');
  const lines = [`\ndescribe(${q1(`${batch.title}, ruled ${DATE}`)}, () => {`];
  if (tested.length > 0) {
    lines.push("  it('converts as the reader ruled', () => {");
    for (const r of tested) lines.push(`    same(${q1(r.word)}, ${q1(r.classical)});`);
    lines.push('  });');
  }
  // Inflected answers the pipeline cannot derive yet: a stem or a rule is
  // missing, and a lexicon row would only hide it.
  for (const r of plan.inflected) lines.push(`  it.todo(${q1(`${r.word} → ${r.classical}`)});`);
  lines.push('});\n');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/\n*$/, '\n') + lines.join('\n'));
}

console.log('\nwritten. Next: pnpm run build && pnpm test, then node scripts/eval.mjs.');
