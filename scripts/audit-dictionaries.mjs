#!/usr/bin/env node
/**
 * Audit the three stem tiers for defects that need no bichig reader to find.
 *
 *   pnpm build && node scripts/audit-dictionaries.mjs [--show N] [--json OUT] [--log OUT.jsonl]
 *
 * `--log` writes the rows that still decide what `convert` emits — plus the
 * toli headwords a verb reading now outranks — as `audit` records for
 * `scripts/build-review-queue.mjs`, so a reader settles them in small batches
 * (docs/error-loop.md).
 *
 * Every check here compares a row against something with **more** authority
 * than the row: the reader's rulings, the reviewed tiers, or a categorical
 * rule already in force (CLAUDE.md, "Authority"). A row the audit flags is a
 * candidate, not a verdict; what to do with each class is in
 * `docs/data-and-accuracy.md`, "The dictionary audit".
 *
 * Checks, by tier:
 *
 *   converb-vowel     a -ж/-ч form on a known verb stem whose row ends ǰi/či.
 *                     The reader: "it mistook жу жү чу чү for жи чи"; the
 *                     imperfective converb is ǰu/ǰü/ču/čü. (гарч `γarči`)
 *   verb-disagrees    a row for an inflected verb form that differs, in
 *                     script, from what the verb table builds on a reviewed
 *                     stem. Wider than converb-vowel; read before trusting.
 *   harmony           the Cyrillic is wholly back (or front) and the Classical
 *                     carries only front (or back) vowels. Loanwords excluded.
 *   non-initial-o     o/ö after the first syllable in a native word. The rule
 *                     is categorical (.claude/rules/data-rows.md).
 *   tier-conflict     harvested and toli both have the word and share no
 *                     reading, with no curated row to settle it.
 *   inflected-stem    a harvested row that is a reviewed stem plus a nominal
 *                     suffix, i.e. an inflected form stored as a stem.
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const load = (p) => import(pathToFileURL(resolve(ROOT, p)).href);
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const SHOW = Number(opt('--show', 6));
const JSON_OUT = opt('--json', undefined);
const LOG_OUT = opt('--log', undefined);

const { analyze, toScript, harmonyOf, verbEnding, parseVerb, suffixes } =
  await load('dist/index.js');
const { lexiconIndex, harvestedIndex } = await load('dist/data/lexicon.js');
const { toliIndex } = await load('dist/data/toli-lexicon.js');

const script = (c) => {
  try {
    return toScript(c);
  } catch {
    return undefined;
  }
};

/**
 * A loanword by its spelling. Deliberately generous — the data-rows rule is
 * that nothing may be concluded from foreign words, so a false "loan" here
 * only hides a row from a check, never flags one.
 */
const isLoan = (cyr, cls) =>
  /[вфкпцщъ]/.test(cyr.replace(/^[вк]/, '')) ||
  /[ēkh]h|[1-4]|ē|f|p|c/.test(cls) ||
  /^[фпц]/.test(cyr);

const BACK = /[aou]/;
const FRONT = /[eöü]/;
const vowelHarmony = (cls) => {
  const v = cls.replace(/[^aoueöüē]/g, '');
  const b = BACK.test(v);
  const f = FRONT.test(v);
  return b && !f ? 'masculine' : f && !b ? 'feminine' : b && f ? 'mixed' : 'neutral';
};

const tiers = {
  harvested: [...harvestedIndex].flatMap(([cyr, rows]) => rows.map((r) => [cyr, r.classical])),
  toli: [...toliIndex].flatMap(([cyr, rows]) => rows.map((c) => [cyr, c])),
};

const found = {};
const flag = (check, tier, cyr, cls, why) => {
  const key = `${check}\t${tier}`;
  if (found[key] === undefined) found[key] = [];
  found[key].push({ cyrillic: cyr, classical: cls, why });
};

for (const [tier, rows] of Object.entries(tiers)) {
  for (const [cyr, cls] of rows) {
    if (lexiconIndex.has(cyr)) continue; // a curated row already hides it
    const loan = isLoan(cyr, cls);

    // --- verb forms against the verb table, built on a reviewed stem
    const ending = verbEnding(cyr);
    if (ending !== undefined) {
      const verb = parseVerb(cyr);
      if (verb !== undefined && script(verb.classical) !== script(cls)) {
        if (ending.kind === 'converb-imperfective' && /(ǰi|či)$/.test(cls)) {
          flag('converb-vowel', tier, cyr, cls, verb.classical);
        } else {
          flag('verb-disagrees', tier, cyr, cls, `${verb.classical} (${ending.kind})`);
        }
      }
    }

    if (loan) continue;

    // --- harmony
    const ch = harmonyOf(cyr);
    const vh = vowelHarmony(cls);
    if ((ch === 'masculine' && vh === 'feminine') || (ch === 'feminine' && vh === 'masculine')) {
      flag('harmony', tier, cyr, cls, `Cyrillic ${ch}, Classical ${vh}`);
    }

    // --- o/ö after the first syllable (count vowel groups, not letters)
    const groups = cls.replace(/-/g, '').match(/[aeiouöüē]+/g) ?? [];
    if (groups.slice(1).some((g) => /[oö]/.test(g))) {
      flag('non-initial-o', tier, cyr, cls, '');
    }
  }
}

// --- harvested vs toli, unsettled by a curated row
for (const [cyr, toli] of toliIndex) {
  if (lexiconIndex.has(cyr)) continue;
  const harvested = harvestedIndex.get(cyr);
  if (harvested === undefined) continue;
  const hs = new Set(harvested.map((r) => script(r.classical)));
  if (!toli.some((c) => hs.has(script(c)))) {
    flag(
      'tier-conflict',
      'both',
      cyr,
      harvested.map((r) => r.classical).join(' / '),
      `toli: ${toli.join(' / ')}`,
    );
  }
}

// --- inflected forms stored as harvested stems: reviewed stem + suffix
const reviewed = (cyr) => lexiconIndex.get(cyr) ?? harvestedIndex.get(cyr);
for (const [cyr, rows] of harvestedIndex) {
  if (lexiconIndex.has(cyr)) continue;
  for (const s of suffixes) {
    if (!cyr.endsWith(s.cyrillic) || s.cyrillic.length === 0) continue;
    const stemCyr = cyr.slice(0, cyr.length - s.cyrillic.length);
    if (stemCyr.length < 2) continue;
    const stems = reviewed(stemCyr);
    if (stems === undefined) continue;
    for (const r of rows) {
      const hit = stems.find((st) => r.classical === `${st.classical}-${s.classical}`);
      if (hit) flag('inflected-stem', 'harvested', cyr, r.classical, `${stemCyr} + ${s.cyrillic}`);
    }
  }
}

// ------------------------------------------------------------------ report

const order = [
  'converb-vowel',
  'verb-disagrees',
  'harmony',
  'non-initial-o',
  'tier-conflict',
  'inflected-stem',
];
const keys = Object.keys(found).sort(
  (a, b) => order.indexOf(a.split('\t')[0]) - order.indexOf(b.split('\t')[0]) || a.localeCompare(b),
);
const total = { harvested: tiers.harvested.length, toli: tiers.toli.length };
console.log(
  `rows: harvested ${total.harvested}, toli ${total.toli}, lexicon ${[...lexiconIndex.values()].flat().length}\n`,
);
for (const key of keys) {
  const [check, tier] = key.split('\t');
  const rows = found[key];
  console.log(`${check.padEnd(15)} ${tier.padEnd(9)} ${String(rows.length).padStart(5)}`);
  for (const r of rows.slice(0, SHOW)) {
    console.log(`    ${r.cyrillic} = ${r.classical}${r.why ? `   ← ${r.why}` : ''}`);
  }
}
if (JSON_OUT !== undefined) {
  writeFileSync(resolve(JSON_OUT), `${JSON.stringify(found, null, 1)}\n`);
  console.log(`\nfull list → ${JSON_OUT}`);
}

if (LOG_OUT !== undefined) {
  // Loanword o/ö is exempt by rule, and an inflected harvested stem is a
  // tier-hygiene question rather than a wrong spelling: neither goes to a reader.
  const ASK = new Set(['converb-vowel', 'verb-disagrees', 'harmony', 'tier-conflict']);
  const lines = [];
  for (const key of keys) {
    const [check, tier] = key.split('\t');
    if (!ASK.has(check)) continue;
    for (const r of found[key]) {
      const [token, ...rest] = analyze(r.cyrillic);
      if (rest.length > 0 || token === undefined) continue;
      const emitted = token.candidates[0];
      if (emitted === undefined) continue;
      const rowScripts = r.classical.split(' / ').map(script);
      // The competing reading: the verb table's, or toli's for a tier conflict.
      const other = r.why.startsWith('toli: ')
        ? r.why.slice(6).split(' / ')[0]
        : r.why.split(' ')[0];
      // Ask only where the doubt reaches the output: the flagged row is what
      // we emit, or a toli row lost to a reading that is itself unreviewed.
      const emitsRow = rowScripts.includes(emitted.script);
      if (!emitsRow && tier !== 'toli') continue;
      const alternative = emitsRow ? other : r.classical;
      lines.push(
        JSON.stringify({
          kind: 'audit',
          word: r.cyrillic,
          classical: emitted.classical,
          ...(alternative && check !== 'harmony' && { alternative }),
          reason: check,
          note: `${check} (${tier})`,
        }),
      );
    }
  }
  writeFileSync(resolve(LOG_OUT), `${lines.join('\n')}\n`);
  console.log(`${lines.length} audit records → ${LOG_OUT}`);
}
