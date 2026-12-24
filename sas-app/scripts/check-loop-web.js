/**
 * The page needs its loop engine (public/loop-web/loop_web.wasm) to import any loop. The file is not in the repository, so
 * a build without it made a page that looked whole and could import nothing. Now the build of the page says so and ends.
 *
 * Good is the published module, by the digest in src/renderer/services/browserLoopEngine.pin.json, or one that
 * build-loop-web.js made here from the source and with the compiler that the pin names: its loop_web.json says so.
 */
'use strict';

const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

const HOW = 'Build it with "npm run build:loop-web" in sas-app, then build the page again.';
const APP = path.resolve(__dirname, '..');
const json = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

/** The digest of the loop engine that is there, or why the page cannot be built with it. */
function loopEngine(app) {
  const pin = json(path.join(app, 'src/renderer/services/browserLoopEngine.pin.json'));
  const needs = `It needs ${pin.rustc.split(' ').slice(0, 2).join(' ')} with the target wasm32-unknown-unknown.`;
  const module = path.join(app, 'public/loop-web/loop_web.wasm');
  if (!fs.existsSync(module)) {
    return { problem: `The loop engine of the page is missing: public/loop-web/loop_web.wasm. Without it no loop can be imported. ${HOW} ${needs}` };
  }
  const sha256 = createHash('sha256').update(fs.readFileSync(module)).digest('hex');
  if (sha256 === pin.sha256) return { sha256 };
  const built = json(module.replace(/wasm$/, 'json'));
  if (built && built.sha256 === sha256 && built.source === pin.source && built.rustc === pin.rustc) return { sha256 };
  return { problem: `public/loop-web/loop_web.wasm is not the loop engine of this source (SHA-256 ${sha256}). ${HOW} ${needs}` };
}

/** For the page's code, which refuses a module with another digest; empty where there is none to build with. */
const loopEngineSha256 = (app = APP) => loopEngine(app).sha256 || '';

/** For Vite: a build ends here, before anything is written. */
function loopEnginePlugin(app = APP) {
  return {
    name: 'studio-loop-engine',
    apply: 'build',
    buildStart() {
      const { problem } = loopEngine(app);
      if (problem) throw new Error(problem);
    },
  };
}

module.exports = { loopEngineSha256, loopEnginePlugin };
