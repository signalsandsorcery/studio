#!/usr/bin/env node
/** Compiles the main process, the preload script and what they share into dist, and looks that no panel which is only for trying is in it (trial-panels.js). */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { trialOf, mayPay, trialFilesIn, assertNoTrial } = require('./trial-panels');

const APP = path.resolve(__dirname, '..');
const DIST = path.join(APP, 'dist');

/** Takes away what a build for trying left there: tsc never deletes. */
function clearTrial(dist) {
  for (const file of trialFilesIn(dist)) if (!file.startsWith('renderer')) fs.rmSync(path.join(dist, file));
}

/** Puts the files of a test build in the place of the published ones. */
function putTrial(dist, trial, env = process.env) {
  for (const [file, its] of Object.entries({ ...trial.main, ...(mayPay(env) ? trial.paid.main : {}) })) fs.writeFileSync(path.join(dist, file), `module.exports = require(${JSON.stringify(its)});\n`);
}

function build() {
  const trial = trialOf('desktop');
  clearTrial(DIST);
  const { status } = spawnSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', trial ? 'tsconfig.main.try.json' : 'tsconfig.main.json'], { cwd: APP, stdio: 'inherit' });
  if (status !== 0) return status ?? 1;
  if (trial) {
    putTrial(DIST, trial);
    console.log('This app is for trying a panel. It cannot be packaged. ' + (mayPay(process.env)
      ? 'It ASKS THE REAL SERVICE, and that costs: for a person, never for a test.' : 'It is not connected to the service that makes sound (STUDIO_TRY_PAID=1 connects it).'));
  } else {
    assertNoTrial(DIST);
  }
  return 0;
}

module.exports = { clearTrial, putTrial };
if (require.main === module) process.exit(build());
