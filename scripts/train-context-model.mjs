#!/usr/bin/env node
/**
 * Train the context ranker's weights from parallel text, and measure them.
 *
 *   pnpm build && node scripts/train-context-model.mjs [--out .tmp/context-model.json]
 *       [--lyrics .tmp/parallel-lyrics.txt.gz] [--corpus PATH] [--epochs 4]
 *       [--lr 0.3] [--l2 0.0005] [--min-count 3] [--features c,r,p,n,pk,nk]
 *       [--max-shift 0.5,1,2]   caps to report on the held-out set
 *       [--write-shift N]       cap to store in the written model
 *
 * Sources, both optional, both read only from outside the package:
 *
 *   --lyrics   the song-lyrics parallel corpus `scripts/eval-corpus.mjs` uses
 *              (its header has the download command). Silver: its bichig is
 *              another converter's output, Inner Mongolian convention.
 *   --corpus   the private reader-written corpus (`scripts/lib/corpus.mjs`;
 *              default ../gege-corpus or $GEGE_CORPUS). Ground truth.
 *
 * **Split:** a sentence whose `bucketOf()` is 0–19 is held out and only ever
 * scored; 20–99 train. The bucket comes from the Cyrillic alone, so a
 * repeated chorus line always lands on the same side.
 *
 * **What is learned:** for each aligned word with at least two readings and
 * one that matches the reference, a softmax over its readings with score
 * `log(base score) + Σ weights`. Matching is done after the same folds as
 * `eval-corpus.mjs` — suffix connector, FVS and the V+y+i diphthong — so the
 * reference's conventions are never learned as preferences. Where several
 * readings fold to the reference (an attached and a joined -тай), the one the
 * frequency ranker already prefers is the target: style is the reader's
 * ruling, not the corpus's.
 *
 * **What is written:** `--out`, a JSON `ContextModel`. It is derived from the
 * corpora, so it stays out of the repository and out of npm (.tmp is
 * gitignored); see `docs/context-ranker.md`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { bucketOf, loadCorpus } from './lib/corpus.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const OUT = resolve(ROOT, opt('--out', '.tmp/context-model.json'));
const LYRICS = resolve(ROOT, opt('--lyrics', '.tmp/parallel-lyrics.txt.gz'));
const EPOCHS = Number(opt('--epochs', 4));
const LR = Number(opt('--lr', 0.3));
const L2 = Number(opt('--l2', 0.0005));
const MIN_COUNT = Number(opt('--min-count', 3));
/** Feature families to learn, by prefix (`c,r,p,n,pk,nk`); others stay 0. */
const FAMILIES = new Set(opt('--features', 'c,r,p,n,pk,nk').split(','));
const HELD_OUT = 20;

const load = (p) => import(pathToFileURL(resolve(ROOT, p)).href);
const { analyze, contextFeatures, contextRanker, convert, foldScript, frequencyRanker, toScript } =
  await load('dist/index.js');
const { version } = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));

// --------------------------------------------------------------- sentences

const fold = foldScript;
const CAPS = opt('--max-shift', '0.5,1,1.5,2,3,Infinity').split(',').map(Number);

/** [{ cyrillic, script, source }] — one sentence each, both scripts. */
const sentences = [];
if (existsSync(LYRICS)) {
  for (const line of gunzipSync(readFileSync(LYRICS)).toString('utf8').split('\n')) {
    const bar = line.indexOf('|');
    if (bar < 0) continue;
    sentences.push({
      cyrillic: line.slice(0, bar).trim(),
      script: line.slice(bar + 1).trim(),
      source: 'lyrics',
    });
  }
}
const corpus = loadCorpus(opt('--corpus', undefined));
for (const p of corpus.pairs)
  sentences.push({ cyrillic: p.cyrillic, script: p.script, source: 'corpus' });
if (sentences.length === 0) {
  console.error('no sentences: give --lyrics or --corpus (see the header)');
  process.exit(1);
}

// ---------------------------------------------------------------- examples

/**
 * Align the sentence word by word: only when both sides have the same number
 * of space-separated words, and only words that are one word token for us
 * (a clitic split takes two and is skipped). Ragged sentences are never
 * force-aligned — `docs/parallel-corpus.md` measured how that poisons data.
 */
function examples(sentence) {
  const cy = sentence.cyrillic.split(' ').filter(Boolean);
  const bi = sentence.script.split(/[ ]+/).filter(Boolean);
  if (cy.length !== bi.length || cy.length === 0) return [];
  const text = cy.join(' ');
  const analyzed = analyze(text, { maxCandidates: 20 });
  const tokens = analyzed.map((a) => a.token);
  const out = [];
  let pos = 0;
  for (const [i, w] of cy.entries()) {
    const start = pos;
    const end = pos + [...w].length;
    pos = end + 1;
    const inside = [];
    for (const [k, a] of analyzed.entries()) {
      if (a.token.kind === 'word' && a.token.start >= start && a.token.end <= end) inside.push(k);
    }
    if (inside.length !== 1) continue;
    const index = inside[0];
    // One reading per folded spelling, the base ranker's preferred one: style
    // variants are not the model's to choose between (see the header).
    const seen = new Set();
    const candidates = analyzed[index].candidates.filter((c) => {
      const k = fold(c.script);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    if (candidates.length === 0) continue;
    const ref = fold(bi[i]);
    const match = readerForm(
      candidates,
      candidates.findIndex((c) => fold(c.script) === ref),
    );
    const context = { tokens, index };
    out.push({
      gold: match,
      base: candidates.map((c) => Math.log(Math.max(frequencyRanker.score(c, context), 1e-12))),
      curated: candidates.map((c) => c.provenance === 'lexicon'),
      features: candidates.map((c) => contextFeatures(c, context)),
    });
  }
  return out;
}

/**
 * The lyrics write the accusative before a following case or the reflexive
 * (`čai-yi-ban`, `degüü-yi-eče`); the reader's convention does not
 * (`toluγai-ban`, `γer-e-ben`, `degüü-eče` in test/rulings.test.ts). Where the
 * reference is such a reading and the same stem has the reading without that
 * accusative, the reader's form is the answer. Learned unmapped, the model
 * picked the corpus's habit up and spent its whole 0.25 on it.
 */
let retargeted = 0;
const cats = (c) => c.segmentation.suffixes.map((s) => s.category);
function readerForm(candidates, gold) {
  if (gold < 0) return gold;
  const c = candidates[gold];
  const own = cats(c);
  const k = own.indexOf('accusative');
  if (k < 0 || k === own.length - 1) return gold;
  const want = [...own.slice(0, k), ...own.slice(k + 1)].join('+');
  const plain = candidates.findIndex(
    (d) => d.segmentation.stem === c.segmentation.stem && cats(d).join('+') === want,
  );
  if (plain < 0) return gold;
  retargeted++;
  return plain;
}

const train = [];
const test = [];
const t0 = Date.now();
for (const s of sentences) {
  const ex = examples(s);
  (bucketOf(s.cyrillic) < HELD_OUT ? test : train).push(...ex);
}
console.log(
  `${sentences.length} sentences (${corpus.pairs.length} from the private corpus) → ` +
    `${train.length} train / ${test.length} held-out aligned words, ${((Date.now() - t0) / 1000).toFixed(0)}s;` +
    ` ${retargeted} accusative-before-case references mapped to the reader's form`,
);

// ---------------------------------------------------------------- training

/** Only examples that can teach anything: ambiguous, with a reachable answer. */
const learnable = train.filter((e) => e.gold >= 0 && e.base.length > 1);

const counts = new Map();
for (const e of learnable)
  for (const fs of e.features) for (const f of fs) counts.set(f, (counts.get(f) ?? 0) + 1);
const keep = (f) => FAMILIES.has(f.slice(0, f.indexOf('|'))) && (counts.get(f) ?? 0) >= MIN_COUNT;

const w = new Map();
const scoreOf = (e, i) => {
  let s = e.base[i];
  for (const f of e.features[i]) s += w.get(f) ?? 0;
  return s;
};
for (let epoch = 0; epoch < EPOCHS; epoch++) {
  const lr = LR / (1 + epoch);
  // A fixed shuffle per epoch, seeded, so a run is reproducible.
  let seed = 1234 + epoch;
  const rand = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed / 2 ** 32;
  };
  const order = learnable.map((_, i) => i).sort(() => rand() - 0.5);
  for (const k of order) {
    const e = learnable[k];
    // The target is the first matching reading in base order — see the header.
    const target = e.gold;
    const scores = e.base.map((_, i) => scoreOf(e, i));
    const max = Math.max(...scores);
    const exps = scores.map((s) => Math.exp(s - max));
    const z = exps.reduce((a, b) => a + b, 0);
    for (let i = 0; i < scores.length; i++) {
      const g = (i === target ? 1 : 0) - exps[i] / z;
      if (Math.abs(g) < 1e-6) continue;
      for (const f of e.features[i]) {
        if (!keep(f)) continue;
        const old = w.get(f) ?? 0;
        w.set(f, old + lr * (g - L2 * old));
      }
    }
  }
}

// ----------------------------------------------------------------- measure

let cap = Number.POSITIVE_INFINITY;
const capped = (e, i) => {
  let s = 0;
  for (const f of e.features[i]) s += w.get(f) ?? 0;
  // The same clamp as `contextRanker`: a curated reading is never sunk.
  return e.base[i] + Math.max(e.curated[i] ? 0 : -cap, Math.min(cap, s));
};
function accuracy(set, withModel) {
  let right = 0;
  for (const e of set) {
    if (e.gold < 0) continue;
    let pick = 0;
    if (withModel) {
      let best = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < e.base.length; i++) {
        const s = capped(e, i);
        if (s > best) {
          best = s;
          pick = i;
        }
      }
    }
    if (pick === e.gold) right++;
  }
  return right;
}
const pct = (a, b) => `${((100 * a) / b).toFixed(2)}%`;
const reachable = (set) => set.filter((e) => e.gold >= 0).length;

const before = accuracy(test, false);
console.log(
  `HELD-OUT  without the model ${pct(before, test.length)}` +
    `  (${reachable(test)} of ${test.length} have the reference among our readings)`,
);
for (const c of CAPS) {
  cap = c;
  const after = accuracy(test, true);
  console.log(
    `  max-shift ${String(c).padEnd(8)} ${pct(after, test.length)}  (${after - before >= 0 ? '+' : ''}${after - before})`,
  );
}
cap = Number.POSITIVE_INFINITY;

const weights = {};
for (const [f, v] of [...w.entries()].sort())
  if (Math.abs(v) >= 0.01) weights[f] = Number(v.toFixed(3));
mkdirSync(dirname(OUT), { recursive: true });
const SHIFT = opt('--write-shift', undefined);
const model = { format: 'gege-context/1', converter: version, weights };
if (SHIFT !== undefined) model.maxShift = Number(SHIFT);
writeFileSync(OUT, `${JSON.stringify(model)}\n`);
console.log(
  `${Object.keys(weights).length} weights, maxShift ${model.maxShift ?? 'none'} → ${OUT}`,
);

// ------------------------------------------------- guards, with the written model

/**
 * The held-out sentences are silver text in another convention, so the model
 * is also run, as written (cap included), over the three sets a reader
 * stands behind: the rulings, and the two held-out word fixtures. A model
 * that wins on the lyrics and loses a ruling must not be loaded.
 */
const ranker = contextRanker(model);
const RULINGS = readFileSync(resolve(ROOT, 'test/rulings.test.ts'), 'utf8');
const seenRuling = new Set();
const rulings = [...RULINGS.matchAll(/same\(\s*'([а-яөүёА-ЯӨҮЁ]+)'\s*,\s*'([^']+)'\s*\)/g)]
  .map((m) => ({ cyrillic: m[1].toLowerCase(), classical: m[2] }))
  .filter(
    (r) =>
      !seenRuling.has(`${r.cyrillic}\t${r.classical}`) &&
      seenRuling.add(`${r.cyrillic}\t${r.classical}`),
  );
const fixture = (name) =>
  JSON.parse(readFileSync(resolve(ROOT, `test/fixtures/${name}.json`), 'utf8')).entries.filter(
    (r) => r.cyrillic && r.classical && r.detached !== false,
  );
console.log('guards (exact script match, default ranker → with this model):');
for (const [name, rows] of [
  ['rulings', rulings],
  ['harvested-inflected', fixture('harvested-inflected')],
  ['verb-gold', fixture('verb-gold')],
]) {
  let before = 0;
  let after = 0;
  const lost = [];
  for (const r of rows) {
    let want;
    try {
      want = toScript(r.classical);
    } catch {
      continue;
    }
    const b = convert(r.cyrillic) === want;
    const a = convert(r.cyrillic, { ranker }) === want;
    if (b) before++;
    if (a) after++;
    if (b && !a) lost.push(`${r.cyrillic} → ${r.classical}`);
  }
  console.log(`  ${name.padEnd(20)} ${before}/${rows.length} → ${after}/${rows.length}`);
  if (name === 'rulings' && lost.length > 0) console.log(`    LOST: ${lost.join(', ')}`);
}
