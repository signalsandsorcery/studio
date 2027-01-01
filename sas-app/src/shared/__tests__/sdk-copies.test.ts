/**
 * The app keeps copies of a few plugin SDK files, because its main process cannot load the SDK's package (it
 * pulls in React). This compares their source text, so an edit on one side fails here even when no example in
 * the parity tests beside the copies reaches it. What may differ is written down below, and nothing else may.
 */
import * as fs from 'fs';
import * as path from 'path';

const APP = path.resolve(__dirname, '../..');
const SDK = path.resolve(__dirname, '../../../../sas-plugin-sdk/src');
const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

/** [app file, SDK file] */
const EXACT: ReadonlyArray<readonly [string, string]> = [
  ['shared/constants/sdk-version.ts', 'constants/sdk-version.ts'],
  ['shared/utils/format-concurrent-tracks.ts', 'utils/format-concurrent-tracks.ts'],
  ['shared/utils/sound-history.ts', 'utils/sound-history.ts'],
  ['shared/utils/time-signature.ts', 'utils/time-signature.ts'],
  ['renderer/components/SorceryProgressBar.tsx', 'components/SorceryProgressBar.tsx'],
];

/** [file, [text in the SDK, text in the app's copy]...]. The copy also starts with a header of its own. */
const TYPES = ["from './types/plugin-sdk.types'", "from '../types/plugin-sdk.types'"] as const;
const METER = ["from './utils/time-signature'", "from '../utils/time-signature'"] as const;
const ADAPTED: ReadonlyArray<readonly [string, ReadonlyArray<readonly [string, string]>]> = [
  ['crossfade-meta.ts', [TYPES, METER]],
  ['fade-meta.ts', [METER, ['FADE_FLOOR_DB, gainToDb }', 'gainToDb }']]],
  ['crossfade-inpaint.ts', [
    TYPES,
    ["const PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];", "import { midiToNoteName } from '../utils/midi-note-names';"],
    ['return `${PITCH_NAMES[((p % 12) + 12) % 12]}${Math.floor(p / 12) - 1}`;', 'return midiToNoteName(p);'],
  ]],
];

describe('copies of plugin SDK files', () => {
  test.each(EXACT)('%s is the SDK file, byte for byte', (app, sdk) => {
    expect(read(APP, app)).toBe(read(SDK, sdk));
  });

  test.each(ADAPTED)('shared/transition/%s differs from the SDK only where it says so', (file, changes) => {
    let expected = read(SDK, file);
    for (const [sdk, app] of changes) {
      expect(expected.split(sdk)).toHaveLength(2);
      expected = expected.replace(sdk, () => app);
    }
    const copy = read(APP, `shared/transition/${file}`);
    const header = /^\/\*\*\n \* MAINTAINED COPY of [\s\S]*?\*\/\n\n/.exec(copy)?.[0] ?? '';
    expect(header).not.toBe('');
    // The header took the `/**` of the file's own first comment, which is `/*` in the copy.
    expect(copy.slice(header.length).replace(/^\/\*\n/, '/**\n')).toBe(expected);
  });

  test('volume-conversion.ts is the SDK file, followed by what only the app needs', () => {
    const sdk = read(SDK, 'utils/volume-conversion.ts').trimEnd();
    expect(read(APP, 'shared/utils/volume-conversion.ts').slice(0, sdk.length)).toBe(sdk);
  });
});
