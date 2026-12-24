/**
 * The page needs the module public/fx-rack/fx_rack.wasm to play a delay, a chorus, a filter, a drive or a tremolo. The
 * file is not in the repository, so a build without it would make a page that looks whole and plays those five dry.
 * The build of the page says so and ends, as it does for the loop engine (check-loop-web.js).
 *
 * Good is the published module, by the digest in src/renderer/services/browserFxRack.pin.json, or one that
 * build-fx-rack.js made here from the source and with the compiler that the pin names: its fx_rack.json says so.
 */
'use strict';

const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

// One command builds both modules that the page needs; "npm run build:loop-web" is the same.
const HOW = 'Build it with "npm run build:web-modules" in sas-app, then build the page again.';
const APP = path.resolve(__dirname, '..');
const json = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
};

/** The digest of the module that is there, or why the page cannot be built with it. */
function fxRack(app) {
  const pin = json(path.join(app, 'src/renderer/services/browserFxRack.pin.json'));
  const needs = `It needs ${pin.rustc.split(' ').slice(0, 2).join(' ')} with the target wasm32-unknown-unknown.`;
  const module = path.join(app, 'public/fx-rack/fx_rack.wasm');
  if (!fs.existsSync(module)) {
    return { problem: `The effects of the page are missing: public/fx-rack/fx_rack.wasm. Without it a delay, chorus, filter, drive or tremolo is not heard. ${HOW} ${needs}` };
  }
  const sha256 = createHash('sha256').update(fs.readFileSync(module)).digest('hex');
  if (sha256 === pin.sha256) return { sha256 };
  const built = json(module.replace(/wasm$/, 'json'));
  if (built && built.sha256 === sha256 && built.source === pin.source && built.rustc === pin.rustc) return { sha256 };
  return { problem: `public/fx-rack/fx_rack.wasm is not built from this source (SHA-256 ${sha256}). ${HOW} ${needs}` };
}

/** For the page's code, which refuses a module with another digest; empty where there is none to build with. */
const fxRackSha256 = (app = APP) => fxRack(app).sha256 || '';

/** For Vite: a build ends here, before anything is written. */
function fxRackPlugin(app = APP) {
  return {
    name: 'studio-fx-rack',
    apply: 'build',
    buildStart() {
      const { problem } = fxRack(app);
      if (problem) throw new Error(problem);
    },
  };
}

module.exports = { fxRackSha256, fxRackPlugin };
