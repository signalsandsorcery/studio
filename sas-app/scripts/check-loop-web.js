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

/** The packages that `names` need, themselves included, as the lock file has them. */
function lockedWith(lock, names) {
  const all = lock.split('[[package]]\n').slice(1).map((text) => ({
    text: text.trim(), name: /^name = "(.+)"$/m.exec(text)[1], version: /^version = "(.+)"$/m.exec(text)[1],
    needs: [...(/^dependencies = \[\n([^\]]*)\]/m.exec(text)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(([, need]) => need.split(' ')),
  }));
  const found = new Set();
  const add = ([name, version]) => {
    for (const one of all) {
      if (one.name !== name || (version && one.version !== version) || found.has(one)) continue;
      found.add(one);
      one.needs.forEach(add);
    }
  };
  names.forEach((name) => add([name]));
  return [...found].map((one) => one.text).sort();
}

/**
 * One digest of what the loop engine is built from, as the pin names it: its own crate, the parts of the audio tool that are
 * there without that crate's feature `tool`, and the locked packages that these need. Another change of the audio tool leaves
 * the engine as it is, and the digest too.
 */
function loopSource(native = path.resolve(APP, '../sas-native-tools')) {
  const read = (file) => fs.readFileSync(path.join(native, file), 'utf8').replace(/\r\n/g, '\n');
  const table = (toml, name) => toml.split(/^(?=\[)/m).find((part) => part.startsWith(`[${name}]\n`)) ?? '';
  const needed = (toml) => table(toml, 'dependencies').split('\n').filter((line) => /^[\w-]+ = /.test(line) && !/optional = true/.test(line));
  const shared = [...read('audio-tool/src/lib.rs').matchAll(/(.*)\n(?:pub )?mod (\w+);/g)].filter(([, before]) => before !== '#[cfg(feature = "tool")]').map(([, , name]) => `audio-tool/src/${name}.rs`);
  const engine = read('loop-web/Cargo.toml');
  const tool = needed(read('audio-tool/Cargo.toml'));
  const names = [...tool, ...needed(engine)].map((line) => line.split(' = ')[0]).filter((name) => name !== 'sas-native-audio-tool');
  const parts = [
    ...['Cargo.toml', 'loop-web/Cargo.toml', 'loop-web/src/lib.rs', ...shared.sort()].map((file) => [file, read(file)]),
    ['audio-tool needs', tool.join('\n')],
    ['Cargo.lock', lockedWith(read('Cargo.lock'), names).join('\n\n')],
  ];
  const source = createHash('sha256');
  for (const [name, text] of parts) source.update(`${name}\0`).update(text).update('\0');
  return source.digest('hex');
}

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

module.exports = { loopEngineSha256, loopEnginePlugin, loopSource, lockedWith };
