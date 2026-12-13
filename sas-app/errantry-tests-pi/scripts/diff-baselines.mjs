#!/usr/bin/env node
/**
 * Compare two Errantry-PI baseline JSON files and emit a markdown diff.
 *
 * Usage:
 *   node errantry-tests-pi/scripts/diff-baselines.mjs A.json B.json
 *
 * Common pattern (mirrors the CLI suite's workflow):
 *   1. Run the suite — `latest.json` lands in errantry-tests-pi/baselines/
 *   2. Copy it: cp baselines/latest.json baselines/before.json
 *   3. Edit a tool description / error envelope / panel-tools.ts / chat-plugin
 *      system prompt — i.e. anything PI's Gemini agent sees
 *   4. Re-run the suite — new latest.json
 *   5. Diff: node errantry-tests-pi/scripts/diff-baselines.mjs \
 *            errantry-tests-pi/baselines/before.json \
 *            errantry-tests-pi/baselines/latest.json
 *
 * Negative deltas in the friction column mean your change improved
 * agent legibility for the PI surface. Positive deltas mean it regressed.
 */
import { readFileSync } from 'node:fs';

const [, , aPath, bPath] = process.argv;
if (!aPath || !bPath) {
  console.error('Usage: diff-baselines.mjs <baseline-A.json> <baseline-B.json>');
  process.exit(1);
}

const a = JSON.parse(readFileSync(aPath, 'utf8'));
const b = JSON.parse(readFileSync(bPath, 'utf8'));

const indexByTest = (baseline) => {
  const map = new Map();
  for (const t of baseline.tests) map.set(`${t.spec}::${t.test}`, t);
  return map;
};

const aMap = indexByTest(a);
const bMap = indexByTest(b);
const allKeys = new Set([...aMap.keys(), ...bMap.keys()]);

console.log(`# Errantry-PI baseline diff\n`);
console.log(`- A: \`${aPath}\` (${a.generatedAt})`);
console.log(`- B: \`${bPath}\` (${b.generatedAt})`);
console.log();
console.log(`## Aggregate\n`);
console.log(`| metric | A | B | delta |`);
console.log(`|---|---:|---:|---:|`);
for (const k of [
  'iterations',
  'toolCalls',
  'clarificationsRequested',
  'errorsEncountered',
  'errorsRecovered',
  'avgFriction',
]) {
  const av = a.aggregate[k] ?? 0;
  const bv = b.aggregate[k] ?? 0;
  const delta = bv - av;
  const sign = delta > 0 ? '+' : '';
  const emoji =
    k === 'avgFriction' || k === 'errorsEncountered' || k === 'iterations'
      ? delta < 0
        ? ' 🟢'
        : delta > 0
          ? ' 🔴'
          : ''
      : '';
  console.log(`| ${k} | ${fmt(av)} | ${fmt(bv)} | ${sign}${fmt(delta)}${emoji} |`);
}

console.log(`\n## Per-test changes (sorted by friction delta)\n`);
console.log(
  `| test | A friction | B friction | delta | A iter | B iter | A errors | B errors |`,
);
console.log(`|---|---:|---:|---:|---:|---:|---:|---:|`);
const rows = [];
for (const k of allKeys) {
  const av = aMap.get(k);
  const bv = bMap.get(k);
  if (!av || !bv) continue; // skip tests that don't exist in both baselines
  const fA = av.frictionScore;
  const fB = bv.frictionScore;
  rows.push({
    test: shortName(k),
    fA,
    fB,
    deltaF: fB - fA,
    iA: av.iterations,
    iB: bv.iterations,
    eA: av.errorsEncountered,
    eB: bv.errorsEncountered,
  });
}
rows.sort((x, y) => Math.abs(y.deltaF) - Math.abs(x.deltaF));
for (const r of rows) {
  const emoji = r.deltaF < 0 ? ' 🟢' : r.deltaF > 0 ? ' 🔴' : '';
  console.log(
    `| ${r.test} | ${fmt(r.fA)} | ${fmt(r.fB)} | ${r.deltaF > 0 ? '+' : ''}${fmt(r.deltaF)}${emoji} | ${r.iA} | ${r.iB} | ${r.eA} | ${r.eB} |`,
  );
}

const onlyInA = [...aMap.keys()].filter((k) => !bMap.has(k));
const onlyInB = [...bMap.keys()].filter((k) => !aMap.has(k));
if (onlyInA.length) console.log(`\n_Tests only in A (removed in B):_ ${onlyInA.length}`);
if (onlyInB.length) console.log(`\n_Tests only in B (added since A):_ ${onlyInB.length}`);

function fmt(n) {
  if (typeof n !== 'number') return String(n);
  if (Number.isInteger(n)) return String(n);
  return n.toFixed(2);
}

function shortName(key) {
  const [spec, ...rest] = key.split('::');
  return `${spec.replace(/\.spec\.ts$/, '')} · ${rest.join('::')}`;
}
