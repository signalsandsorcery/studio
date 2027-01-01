import * as fs from 'fs';
import * as path from 'path';
import { OPEN_SOURCE_SYNTH_AND_DSP_NOTICES } from '../OpenSourceNoticesSection';
import wasmPins from '../../../services/browserWasmEngines.pin.json';

describe('OpenSourceNoticesSection Wasm legal & pin parity', () => {
  const thirdPartyNoticesPath = path.resolve(__dirname, '../../../../../../THIRD_PARTY_NOTICES.md');
  const thirdPartyNotices = fs.readFileSync(thirdPartyNoticesPath, 'utf8');

  it('lists Simulacrum plus all nine wasm-v0.1.0 engines with exact pinned commit URLs', () => {
    expect(OPEN_SOURCE_SYNTH_AND_DSP_NOTICES).toHaveLength(10);

    const simulacrum = OPEN_SOURCE_SYNTH_AND_DSP_NOTICES.find((n) => n.id === 'simulacrum-synth');
    expect(simulacrum).toBeDefined();
    expect(simulacrum?.license).toBe('MIT');
    expect(simulacrum?.sourceUrl).toBe(
      'https://github.com/signalsandsorcery/simulacrum-synth/tree/8b76de22bf78dfe6dfd7d9f104ef3550c1b3bf27'
    );

    const pinnedEntries = [wasmPins.surgeBaseline, ...wasmPins.engines];
    expect(pinnedEntries).toHaveLength(9);

    for (const pin of pinnedEntries) {
      const notice = OPEN_SOURCE_SYNTH_AND_DSP_NOTICES.find((n) => n.id === pin.id);
      expect(notice).toBeDefined();
      expect(notice?.license).toBe(pin.license);
      expect(notice?.sourceUrl).toBe(`https://github.com/${pin.repo}/tree/${pin.commit}`);
      expect(notice?.notes).toContain(`Release ${pin.tag} (${pin.commit.slice(0, 8)})`);
    }
  });

  it('exposes separate CloudSeed and Signalsmith Stretch links and matches THIRD_PARTY_NOTICES.md', () => {
    const cloudseed = OPEN_SOURCE_SYNTH_AND_DSP_NOTICES.find((n) => n.id === 'cloudseed-wasm');
    const signalsmith = OPEN_SOURCE_SYNTH_AND_DSP_NOTICES.find((n) => n.id === 'signalsmith-stretch-wasm');

    expect(cloudseed?.sourceUrl).toBe(
      'https://github.com/signalsandsorcery/cloudseed-wasm-headless/tree/ffb134aedf01a96838ad7a25d125a84733bc49bc'
    );
    expect(signalsmith?.sourceUrl).toBe(
      'https://github.com/signalsandsorcery/signalsmith-stretch-wasm/tree/914f301f85e9a0681e2494d7ffd21e094580c55b'
    );
    expect(cloudseed?.sourceUrl).not.toBe(signalsmith?.sourceUrl);

    for (const item of OPEN_SOURCE_SYNTH_AND_DSP_NOTICES) {
      expect(thirdPartyNotices).toContain(item.sourceUrl);
    }
    expect(thirdPartyNotices).toContain('https://github.com/signalsandsorcery/grimoire-daw-engine');
  });
});
