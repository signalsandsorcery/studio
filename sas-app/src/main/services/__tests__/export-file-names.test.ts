/** Names that musicians give, as names of files: every system takes them, no two are the same, and nothing of a title is lost without need. */
import * as path from 'path';
import { fileBase } from '../../../shared/path-name';
import { sanitizeFileBaseName } from '../../../shared/utils/sanitize-text';
import { sanitizeSasplayFileName } from '../../../renderer/services/browserSasplayExport';
import { assignUniqueFilenames, sanitizeFilename } from '../../utils/midi-file-writer';
import { makeExportFileNamer } from '../../tools/core/core-transport-handlers';
import { safeName } from '../arranger/arrangement-export-plan';
import { sanitizeProjectName } from '../core-project-session';

const makers: [string, (name: string) => string][] = [
  ['an arrangement export', safeName], ['a project', sanitizeProjectName], ['a track', sanitizeFilename],
  ['a scene or song', (name) => sanitizeFileBaseName(name)], ['a song copy on Web', (name) => sanitizeSasplayFileName(name).replace(/\.sasplay$/, '')],
];
const odd = ['AC/DC: "Live"? <2>|*', 'CON', 'aux', 'nul.mix', '...And Justice', 'Wait...', 'End . ', '   ', '', '..', 'a\u0000b\nc\u007f', '歌'.repeat(250), '🥁'.repeat(150), `${'x'.repeat(79)}🥁`, 'half \ud83e', 'y'.repeat(500)];

describe.each(makers)('%s', (_, make) => {
  it.each(odd)('%j', (name) => {
    const made = make(name);
    // eslint-disable-next-line no-control-regex
    expect(made).not.toMatch(/[<>:"/\\|?*\u0000-\u001f\u007f]/);
    expect(made).toMatch(/^[^. ]/); // not hidden
    expect(made).not.toMatch(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i);
    expect(made).not.toMatch(/[\uD800-\uDFFF]/u); // no half of a character
    expect(Buffer.byteLength(made)).toBeLessThanOrEqual(200); // a system takes 255, and endings follow
  });

  it.each(['Café', '夜の歌', 'Ночь', 'Ｎｏｒｄ'])('keeps %s', (name) => expect(make(name)).toBe(name));
});

it('a name ends in no dot or space: Windows takes them away', () => {
  for (const name of ['Wait...', 'End . ']) for (const make of [safeName, fileBase]) expect(make(name)).toMatch(/[^. ]$/);
});

describe('the files of one export', () => {
  const names = (name: string, labels: string[]): string[] => {
    let asked = 0;
    const { mixPath, fileOf } = makeExportFileNamer('/out', name, true, (text) => { if (++asked > 500) throw Error('it never ends'); return safeName(text); });
    return [mixPath!, ...labels.map(fileOf)].map((file) => path.basename(file));
  };

  it.each([['80 letters', 'n'.repeat(80)], ['a long one in Japanese', '歌'.repeat(80)], ['emoji', '🥁'.repeat(60)]])('each has its own name, with its label: %s', (_, name) => {
    const made = names(safeName(name), ['Drums', 'Drums', 'Bass', `${'long '.repeat(20)}one`, `${'long '.repeat(20)}two`]);
    expect(new Set(made.map((file) => file.toLowerCase())).size).toBe(made.length);
    expect(made[0]).toMatch(/ Mix\.wav$/);
    expect(made[1]).toMatch(/ Drums\.wav$/);
    expect(made[2]).toMatch(/ Drums 2\.wav$/);
    for (const file of made) expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255);
  });

  it('short names are as they were', () => {
    expect(names('Song', ['Mix', 'Bass', 'bass'])).toEqual(['Song Mix.wav', 'Song Mix 2.wav', 'Song Bass.wav', 'Song bass 2.wav']);
    expect(assignUniqueFilenames(['Kick', 'kick'])).toEqual(['Kick.mid', 'kick_2.mid']);
  });
});
