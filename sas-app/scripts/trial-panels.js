/**
 * A page for trying a panel that is not published: STUDIO_TRY=loops-from-words STUDIO_BASE=/studio/try/ and then the usual
 * build of the page. It goes to a folder of its own. Every other build stops when it finds any of such a panel in itself.
 */
'use strict';

const path = require('path');

const SRC = path.resolve(__dirname, '../src');
/** For each panel that can be tried: its file, and what is found in a page that contains it. */
const TRIALS = {
  'loops-from-words': {
    file: path.join(SRC, 'renderer/components/loops-from-words/trial.ts'),
    folders: ['/components/loops-from-words/', '/audio/loops-from-words/'],
    marks: ['@signalsandsorcery/prompted-loops', 'sas-word-loops', 'word-loops-panel'],
  },
};
const PUBLIC_BASE = '/studio/';

function trialOf(env = process.env) {
  const name = env.STUDIO_TRY || '';
  if (!name) return null;
  const trial = Object.prototype.hasOwnProperty.call(TRIALS, name) ? TRIALS[name] : null;
  if (!trial) throw Error(`STUDIO_TRY names no panel that can be tried: ${name}. There is: ${Object.keys(TRIALS).join(', ')}.`);
  const base = `/${(env.STUDIO_BASE || PUBLIC_BASE).replace(/^\/+|\/+$/g, '')}/`;
  if (base === PUBLIC_BASE) throw Error(`A page for trying a panel cannot have the address of the published one. Set STUDIO_BASE, for example ${PUBLIC_BASE}try/.`);
  return trial;
}

/** The files of a finished page that contain something of a panel that is only for trying. */
function trialLeftovers(bundle) {
  const marks = Object.values(TRIALS).flatMap((trial) => trial.marks);
  const folders = Object.values(TRIALS).flatMap((trial) => trial.folders);
  return Object.values(bundle).filter((file) => {
    if (file.type === 'chunk' && Object.keys(file.modules || {}).some((id) => folders.some((folder) => id.replace(/\\/g, '/').includes(folder)))) return true;
    const text = file.type === 'chunk' ? file.code : typeof file.source === 'string' ? file.source : Buffer.from(file.source || '').toString('latin1');
    return marks.some((mark) => text.includes(mark));
  }).map((file) => file.fileName);
}

function trialPanelsPlugin(env = process.env) {
  const trial = trialOf(env);
  return {
    name: 'studio-trial-panels',
    enforce: 'pre',
    resolveId(source) {
      return trial && /(^|\/)trial-panels$/.test(source) ? trial.file : null;
    },
    generateBundle(_options, bundle) {
      const found = trialLeftovers(bundle);
      if (!trial && found.length) this.error(`A panel that is only for trying is in the published page: ${found.join(', ')}`);
      if (trial && !found.length) this.error('The page for trying a panel does not contain it.');
    },
  };
}

module.exports = { TRIALS, trialOf, trialLeftovers, trialPanelsPlugin };
