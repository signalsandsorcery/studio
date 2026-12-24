/**
 * The page needs its loop engine (public/loop-web/loop_web.wasm) to import any loop, and refuses one with another digest
 * than src/renderer/services/browserLoopEngine.pin.json. The file is not in the repository, so a build without it made a
 * page that looked whole and could import nothing. Now the build of the page says so and ends.
 */
'use strict';

const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

const HOW = 'Build it with "npm run build:loop-web" in sas-app, then build the page again.';

/** Why the page cannot be built with the loop engine that is there, or null. */
function loopEngineProblem(app) {
  const pin = JSON.parse(fs.readFileSync(path.join(app, 'src/renderer/services/browserLoopEngine.pin.json'), 'utf8'));
  const needs = `It needs ${pin.rustc.split(' ').slice(0, 2).join(' ')} with the target wasm32-unknown-unknown.`;
  let wasm;
  try {
    wasm = fs.readFileSync(path.join(app, 'public/loop-web/loop_web.wasm'));
  } catch {
    return `The loop engine of the page is missing: public/loop-web/loop_web.wasm. Without it no loop can be imported. ${HOW} ${needs}`;
  }
  const sha256 = createHash('sha256').update(wasm).digest('hex');
  if (sha256 === pin.sha256) return null;
  return `public/loop-web/loop_web.wasm is not the loop engine of this source: its SHA-256 is ${sha256}, wanted is ${pin.sha256}. The page would refuse it. ${HOW} ${needs}`;
}

/** For Vite: a build ends here, before anything is written. */
function loopEnginePlugin(app = path.resolve(__dirname, '..')) {
  return {
    name: 'studio-loop-engine',
    apply: 'build',
    buildStart() {
      const problem = loopEngineProblem(app);
      if (problem) throw new Error(problem);
    },
  };
}

module.exports = { loopEngineProblem, loopEnginePlugin };
