/**
 * SDK 2.50.0 parity pins for the time-signature work:
 *
 *   1. BYTE pin — `src/shared/utils/time-signature.ts` must be byte-identical
 *      to `sas-plugin-sdk/src/utils/time-signature.ts`. Unlike the transition
 *      metas (headers + import paths legitimately differ), the meter util has
 *      no imports and no app-specific header, so the strongest possible pin
 *      is cheap. `manifestSupportsMeter` gates panels in the renderer AND
 *      content writes in the host AND plugin tools — a fork here would let
 *      the chrome and the guard disagree about what a plugin supports.
 *
 *   2. Behavioral meter cases for the crossfade/fade curve builders — the
 *      new trailing `timeSignature` param must behave identically in the
 *      app copies and the SDK originals (sibling of sdk-parity.test.ts,
 *      which pins the meter-less surface).
 */

import * as fs from 'fs';
import * as path from 'path';

// App copies (what main-process code uses).
import * as appTs from '../../utils/time-signature';
import * as appCrossfade from '../crossfade-meta';
import * as appFade from '../fade-meta';

// SDK originals (what the panels use). Same relative-source import shape as
// sdk-parity.test.ts.
import * as sdkTs from '../../../../../sas-plugin-sdk/src/utils/time-signature';
import * as sdkCrossfade from '../../../../../sas-plugin-sdk/src/crossfade-meta';
import * as sdkFade from '../../../../../sas-plugin-sdk/src/fade-meta';

const APP_UTIL = path.resolve(__dirname, '../../utils/time-signature.ts');
const SDK_UTIL = path.resolve(
  __dirname,
  '../../../../../sas-plugin-sdk/src/utils/time-signature.ts',
);

describe('time-signature util ↔ SDK parity', () => {
  test('the SDK twin is BYTE-IDENTICAL to the app util', () => {
    expect(fs.readFileSync(SDK_UTIL, 'utf8')).toBe(fs.readFileSync(APP_UTIL, 'utf8'));
  });

  test('both sides export the same curated list and parse identically', () => {
    expect([...sdkTs.ALLOWED_TIME_SIGNATURES]).toEqual([...appTs.ALLOWED_TIME_SIGNATURES]);
    for (const ts of appTs.ALLOWED_TIME_SIGNATURES) {
      expect(sdkTs.parseTimeSignature(ts)).toEqual(appTs.parseTimeSignature(ts));
    }
  });

  test('manifestSupportsMeter agrees across a gating fixture matrix', () => {
    const declarations: Array<readonly string[] | '*' | undefined> = [
      undefined,
      '*',
      ['4/4'],
      ['4/4', '3/4'],
      ['*/8'],
      ['*/4', '6/8'],
      ['*'],
    ];
    const meters = ['4/4', '3/4', '6/8', '7/8', '5/4', '15/8', 'waltz', '04/4'];
    for (const declared of declarations) {
      for (const meter of meters) {
        expect(sdkTs.manifestSupportsMeter(declared as string[] | '*' | undefined, meter)).toBe(
          appTs.manifestSupportsMeter(declared as string[] | '*' | undefined, meter),
        );
      }
    }
  });

  test('barsToSeconds / barsToQn agree for every curated meter', () => {
    for (const ts of appTs.ALLOWED_TIME_SIGNATURES) {
      expect(sdkTs.barsToSeconds(4, 133, ts)).toBe(appTs.barsToSeconds(4, 133, ts));
      expect(sdkTs.barsToQn(8, ts)).toBe(appTs.barsToQn(8, ts));
    }
  });
});

describe('curve builders ↔ SDK parity — meter parameter', () => {
  test.each([
    [4, 120, 0.5, undefined],
    [4, 120, 0.5, '4/4'],
    [4, 120, 0.25, '3/4'],
    [2, 174, 0.9, '6/8'],
    [8, 98, 0.5, '7/8'],
  ] as Array<[number, number, number, string | undefined]>)(
    'buildCrossfadeVolumeCurves(%p, %p, slider %p, meter %p) deep-equals',
    (bars, bpm, slider, meter) => {
      expect(appCrossfade.buildCrossfadeVolumeCurves(bars, bpm, slider, 32, meter)).toEqual(
        sdkCrossfade.buildCrossfadeVolumeCurves(bars, bpm, slider, 32, meter),
      );
    },
  );

  test.each([
    [4, 120, 'out', 0.5, 'volume', undefined],
    [4, 120, 'in', 0.5, 'volume', '3/4'],
    [2, 174, 'out', 0.1, 'build', '6/8'],
    [8, 90, 'in', 0.85, 'volume', '12/8'],
  ] as Array<[number, number, 'in' | 'out', number, 'volume' | 'build', string | undefined]>)(
    'buildFadeVolumeCurve(%p, %p, %p, %p, %p, meter %p) deep-equals',
    (bars, bpm, direction, slider, gesture, meter) => {
      expect(appFade.buildFadeVolumeCurve(bars, bpm, direction, slider, gesture, 32, meter)).toEqual(
        sdkFade.buildFadeVolumeCurve(bars, bpm, direction, slider, gesture, 32, meter),
      );
    },
  );

  test('meter omitted reproduces the legacy 4/4 window on BOTH sides', () => {
    const legacySeconds = (4 * 4 * 60) / 120;
    for (const side of [appCrossfade, sdkCrossfade]) {
      const { origin } = side.buildCrossfadeVolumeCurves(4, 120, 0.5);
      expect(origin[origin.length - 1].time).toBe(legacySeconds);
    }
  });
});
