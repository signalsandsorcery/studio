#!/usr/bin/env node
/**
 * Feature census (S-591, D-879): the runnable checklist every legacy-scrub PR re-runs. See README.md.
 *
 *   node scripts/feature-census/census.js --static [--out <file>] [--compare <baseline.json>]
 *   node scripts/feature-census/census.js --compare-live <baseline.json> --current <live.json>
 *   node scripts/feature-census/census.js --live [live.mjs options]      (launches the BUILT app: see live.mjs)
 *
 * --static loads the app's TypeScript through ts-node (tsconfig.scripts.json, transpile-only), with HOME and
 * CFFIXED_USER_HOME pointed at a fresh scratch dir so no module can touch a real profile. Exit codes: 0 = nothing the
 * baseline holds is missing, 1 = a loss (listed), 2 = a usage or load error.
 */
/* eslint-disable @typescript-eslint/no-var-requires -- a plain CommonJS script */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { compareStatic, compareLive } = require('./compare');

const APP = path.resolve(__dirname, '..', '..');
const DEFAULT_STATIC_BASELINE = path.join(__dirname, 'baseline', 'static-baseline.json');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function printReport(kind, result) {
  for (const l of result.losses) console.log(`LOST    ${l}`);
  for (const a of result.added) console.log(`ADDED   ${a}`);
  if (process.argv.includes('--verbose')) for (const c of result.changed) console.log(`CHANGED ${c}`);
  console.log(
    `[census] ${kind} compare: ${result.losses.length} lost, ${result.added.length} added, ${result.changed.length} changed` +
      (result.changed.length > 0 && !process.argv.includes('--verbose') ? ' (--verbose lists changes)' : '')
  );
  return result.losses.length === 0 ? 0 : 1;
}

/** The static census, collected in this process under a scratch HOME (removed afterwards). */
function runStatic() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-census-home-'));
  process.env.HOME = scratch;
  process.env.CFFIXED_USER_HOME = scratch;
  process.env.SAS_REQUIRE_ISOLATED_HOME = '1';
  process.env.SAS_GATEWAY_URL = 'http://127.0.0.1:9';
  // The shipped switches, not this shell's: recording is on unless SAS_STORE_RECORDING=0 (store-recording-lab.ts).
  delete process.env.SAS_STORE_RECORDING;
  const started = Date.now();
  let census;
  // Module-load chatter (the registry's "Registered N tools") goes to stderr so --out - stays clean JSON.
  const log = console.log;
  console.log = (...a) => console.error(...a);
  try {
    require(path.join(APP, 'node_modules', 'ts-node')).register({
      transpileOnly: true,
      project: path.join(APP, 'tsconfig.scripts.json'),
    });
    census = require('./static-census.ts').collectStaticCensus(APP);
  } finally {
    console.log = log;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const out = arg('--out');
  const json = JSON.stringify(census, null, 2) + '\n';
  if (out === '-') process.stdout.write(json);
  else if (out) fs.writeFileSync(out, json);
  console.error(`[census] static: ${JSON.stringify(census.counts)} in ${Date.now() - started} ms`);
  const baselineFile = arg('--compare');
  if (baselineFile === undefined) return 0;
  const baseline = JSON.parse(fs.readFileSync(baselineFile === 'default' ? DEFAULT_STATIC_BASELINE : baselineFile, 'utf8'));
  return printReport('static', compareStatic(baseline, census));
}

function main() {
  if (process.argv.includes('--static')) return runStatic();
  if (process.argv.includes('--compare-live')) {
    const baseline = JSON.parse(fs.readFileSync(arg('--compare-live'), 'utf8'));
    const current = JSON.parse(fs.readFileSync(arg('--current'), 'utf8'));
    return printReport('live', compareLive(baseline, current));
  }
  if (process.argv.includes('--live')) {
    const rest = process.argv.slice(2).filter((a) => a !== '--live');
    const r = spawnSync(process.execPath, [path.join(__dirname, 'live.mjs'), ...rest], { stdio: 'inherit' });
    return r.status ?? 2;
  }
  console.error('usage: census.js --static [--out <file>|-] [--compare <baseline.json>|default] [--verbose]\n' +
    '       census.js --live [--out-dir <dir>] [--compare <live-baseline.json>]\n' +
    '       census.js --compare-live <baseline.json> --current <live.json>');
  return 2;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`[census] error: ${err instanceof Error ? err.stack : String(err)}`);
  process.exitCode = 2;
}
// Imported app modules may leave timers running; the census is done.
setImmediate(() => process.exit(process.exitCode));
