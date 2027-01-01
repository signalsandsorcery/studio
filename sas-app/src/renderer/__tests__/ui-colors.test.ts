/**
 * Every colour on the page is one of ours (`sas-*` in tailwind.config.js): white for what is read, grey for labels, brass
 * for what is pressed or needs a look, green for what is live or worked, red for what failed or removes something.
 * Tailwind's own colours have no such meaning, and light words on solid brass, green or red cannot be read.
 */
import fs from 'fs';
import path from 'path';

const repo = path.resolve(__dirname, '../../../..');
const OWN = /(?<![\w-])(?:text|bg|border|ring|from|to|via|fill|stroke|placeholder|divide|accent|outline|caret|decoration)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black|primary(?:-dark|-light)?|dark-(?:bg|surface(?:-light)?))(?![\w-])/;
const SOLID_WITH_LIGHT_WORDS = /(?<![\w:-])bg-sas-(?:accent|brass|jade|danger)(?![\w/-])[^'"`]*(?<![\w:-])text-sas-(?:text|muted)(?![\w-])/;

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) return /^(node_modules|dist|__tests__|tests)$/.test(entry.name) ? [] : sources(at);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [at] : [];
  });
}

const folders = ['sas-app/src/renderer', ...fs.readdirSync(repo).filter((name) => /^sas-(.*-plugin|plugin-sdk|recorder)$/.test(name))];
const files = folders.flatMap((folder) => sources(path.join(repo, folder)));
const lines = (wrong: RegExp): string[] => files.flatMap((file) => fs.readFileSync(file, 'utf8').split('\n')
  .flatMap((line, i) => (wrong.test(line) ? [`${path.relative(repo, file)}:${i + 1}: ${line.trim()}`] : [])));

it('reads the app and its panels', () => {
  expect(files.length).toBeGreaterThan(150);
});

it('uses our own colours only', () => {
  expect(lines(OWN)).toEqual([]);
});

it('writes in dark on solid brass, green and red', () => {
  expect(lines(SOLID_WITH_LIGHT_WORDS)).toEqual([]);
});

it('writes no words in a grey too faint to read, except on a control that is off', () => {
  // Muted at 60% has 4.1:1 on a panel, where words need 4.5:1. What is disabled, waits or is hidden from a reader may be fainter.
  const faint = /(?<![\w:-])text-sas-(?:muted|accent|brass|danger)\/(?:[1-5]\d|6\d)\b/;
  expect(lines(faint).filter((line) => !/cursor-not-allowed|cursor-wait|aria-hidden/.test(line))).toEqual([]);
});
