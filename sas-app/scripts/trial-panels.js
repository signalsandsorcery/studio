/**
 * Building an app for trying a panel that is not published, with STUDIO_TRY=loops-from-words and then the usual build. On Web
 * the page also needs an address of its own (STUDIO_BASE=/studio/try/) and goes to a folder of its own. Every other build
 * stops when it finds any of such a panel in its finished files, and so does the packaging of a Desktop app.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '../src');
/** For each panel that can be tried: its files, and what is found in an app that contains it. */
const TRIALS = {
  'loops-from-words': {
    web: path.join(SRC, 'renderer/components/loops-from-words/trial-web.ts'),
    desktop: path.join(SRC, 'renderer/components/loops-from-words/trial-desktop.ts'),
    /** On Web: what the page does first, so that it has a store of its own. */
    pageStart: path.join(SRC, 'renderer/components/loops-from-words/page-start.ts'),
    /** In dist, the files that others take the place of: the panel's part of the main process, and a name and folder of its own. */
    main: { 'main/trial-panels.js': './trial/loops', 'main/app-start.js': './trial/start', 'shared/app-identity.js': '../main/trial/identity' },
    /** What takes the place of the file that keeps a test build away from the account's service. */
    paid: { window: path.join(SRC, 'shared/audio/loops-from-words/paid-on.ts'), main: { 'shared/audio/loops-from-words/paid.js': './paid-on' } },
    folders: ['/components/loops-from-words/', '/audio/loops-from-words/', '/main/trial/'],
    marks: ['@signalsandsorcery/prompted-loops', 'word-loops-panel', 'trial:word-loops:', 'signals-and-sorcery-test'],
  },
};
/** The window of a test build says who it is, as its main process does. A page has its own address instead. */
const DESKTOP_IDENTITY = path.join(SRC, 'main/trial/identity.ts');
const PUBLIC_BASE = '/studio/';

/** Only a build that is asked for it in so many words can ask the account's service for something that costs. */
const mayPay = (env) => env.STUDIO_TRY_PAID === '1';

/** The panel this build is for trying, or null for a published one. */
function trialOf(host, env = process.env) {
  const name = env.STUDIO_TRY || '';
  if (!name) {
    if (env.STUDIO_TRY_PAID) throw Error('STUDIO_TRY_PAID is for a build that tries a panel: set STUDIO_TRY too.');
    return null;
  }
  const trial = Object.prototype.hasOwnProperty.call(TRIALS, name) ? TRIALS[name] : null;
  if (!trial) throw Error(`STUDIO_TRY names no panel that can be tried: ${name}. There is: ${Object.keys(TRIALS).join(', ')}.`);
  const base = `/${(env.STUDIO_BASE || PUBLIC_BASE).replace(/^\/+|\/+$/g, '')}/`;
  if (host === 'web' && base === PUBLIC_BASE) throw Error(`A page for trying a panel cannot have the address of the published one. Set STUDIO_BASE, for example ${PUBLIC_BASE}try/.`);
  return trial;
}

const everyTrial = (what) => Object.values(TRIALS).flatMap((trial) => trial[what]);
const inTrialFolder = (file) => everyTrial('folders').some((folder) => file.replace(/\\/g, '/').includes(folder));
const hasMark = (text) => everyTrial('marks').some((mark) => text.includes(mark));

/** The files of a finished page that contain something of a panel that is only for trying. */
function trialLeftovers(bundle) {
  return Object.values(bundle).filter((file) => {
    if (file.type !== 'chunk') return hasMark(typeof file.source === 'string' ? file.source : Buffer.from(file.source || '').toString('latin1'));
    return Object.keys(file.modules || {}).some(inTrialFolder) || hasMark(file.code);
  }).map((file) => file.fileName);
}

/** The same for a folder with a finished Desktop app. The Web pages are built beside it and are no part of it. */
function trialFilesIn(folder) {
  const found = [];
  const look = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (at === folder && /^browser/.test(entry.name)) continue;
      if (entry.isDirectory()) look(file);
      else if (inTrialFolder(`/${path.relative(folder, file)}`) || (/\.(c|m)?js$/.test(entry.name) && hasMark(fs.readFileSync(file, 'utf8')))) found.push(path.relative(folder, file));
    }
  };
  if (fs.existsSync(folder)) look(folder);
  return found;
}

function assertNoTrial(folder) {
  const found = trialFilesIn(folder);
  if (found.length) throw Error(`A panel that is only for trying is in this app: ${found.slice(0, 5).join(', ')}. Build it again without STUDIO_TRY.`);
}

/** For Vite; `host` is 'web' or 'desktop'. */
function trialPanelsPlugin(host, env = process.env) {
  const trial = trialOf(host, env);
  return {
    name: 'studio-trial-panels',
    enforce: 'pre',
    resolveId(source) {
      if (trial && host === 'desktop' && /(^|\/)app-identity$/.test(source)) return DESKTOP_IDENTITY;
      if (trial && host === 'web' && /(^|\/)page-start$/.test(source)) return trial.pageStart;
      if (trial && mayPay(env) && /(^|\/)loops-from-words\/paid$/.test(source)) return trial.paid.window;
      return trial && /(^|\/)trial-panels$/.test(source) ? trial[host] : null;
    },
    generateBundle(_options, bundle) {
      const found = trialLeftovers(bundle);
      if (!trial && found.length) this.error(`A panel that is only for trying is in the published app: ${found.join(', ')}`);
      if (trial && !found.length) this.error('The app for trying a panel does not contain it.');
    },
  };
}

module.exports = { TRIALS, trialOf, mayPay, trialLeftovers, trialFilesIn, assertNoTrial, trialPanelsPlugin };
