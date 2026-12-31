import React, { useState } from 'react';

export interface OpenSourceModuleNotice {
  id: string;
  name: string;
  license: string;
  copyright: string;
  sourceUrl: string;
  licenseUrl: string;
  notes: string;
  disclaimer?: string;
}

export const OPEN_SOURCE_SYNTH_AND_DSP_NOTICES: readonly OpenSourceModuleNotice[] = [
  {
    id: 'simulacrum-synth',
    name: 'Simulacrum Built-In Synthesizer & Preset Library',
    license: 'MIT',
    copyright: 'Copyright © 2026 Signals & Sorcery contributors.',
    sourceUrl: 'https://github.com/signalsandsorcery/simulacrum-synth/tree/8b76de22bf78dfe6dfd7d9f104ef3550c1b3bf27',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    notes: 'First-party pure-Rust no_std/alloc synthesizer core (simulacrum-core / simulacrum-abi) and 3,369 mathematical PatchSpec definitions.',
  },
  {
    id: 'surge-xt-wasm',
    name: 'Surge XT (Unofficial Headless WebAssembly Port)',
    license: 'GPL-3.0-or-later',
    copyright: 'Copyright © 2005–2018 Claes Johanson (Vember Audio); © 2018–2026 Surge Synth Team and contributors; WebAssembly headless ABI adaptation © 2026 Signals & Sorcery.',
    sourceUrl: 'https://github.com/signalsandsorcery/surge-wasm-headless/tree/d850f5b7c139c3e1bee56f9a9cf96096472caae3',
    licenseUrl: 'https://www.gnu.org/licenses/gpl-3.0.html',
    notes: 'Release wasm-v0.1.0 (d850f5b7). Includes first-party Surge XT factory presets and factory wavetables only (third-party contributor banks excluded). Distributed WITHOUT ANY WARRANTY under GNU GPL v3.0 or later.',
    disclaimer: 'Independent headless WebAssembly port — not affiliated with, sponsored by, or endorsed by the Surge Synth Team.',
  },
  {
    id: 'plaits-wasm',
    name: 'Eurorack Macro Synth & Texture DSP (Plaits, Rings, Elements, Clouds)',
    license: 'MIT',
    copyright: 'Copyright © Émilie Gillet.',
    sourceUrl: 'https://github.com/signalsandsorcery/eurorack-wasm-headless/tree/48e497164c2a81cdce3589c53781e3d77e3c5b58',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    notes: 'Release wasm-v0.1.0 (48e49716). Headless WebAssembly build of STM32F synthesis and granular/modal DSP modules.',
    disclaimer: 'Independent port — not affiliated with or endorsed by Mutable Instruments.',
  },
  {
    id: 'msfa-dx7-wasm',
    name: 'MSFA 6-Operator FM Synthesizer',
    license: 'Apache-2.0',
    copyright: 'Copyright © Google Inc. (Raph Levien and contributors).',
    sourceUrl: 'https://github.com/signalsandsorcery/msfa-wasm-headless/tree/988c65aff4c74cf5221d80ac606f2fbee6c24cd5',
    licenseUrl: 'https://www.apache.org/licenses/LICENSE-2.0',
    notes: 'Release wasm-v0.1.0 (988c65af). Headless 6-operator FM synthesis engine with clean-room algorithmic FM presets.',
    disclaimer: 'Not affiliated with or endorsed by Google LLC or Yamaha Corporation.',
  },
  {
    id: 'open303-wasm',
    name: 'Open303 Acid Bassline Synthesizer',
    license: 'MIT',
    copyright: 'Copyright © Robin Schmidt.',
    sourceUrl: 'https://github.com/signalsandsorcery/open303-wasm-headless/tree/925220f1e30988e9403fff49bf3a9cade3efdd99',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    notes: 'Release wasm-v0.1.0 (925220f1). Headless WebAssembly build of the Open303 virtual-analog bassline DSP core.',
  },
  {
    id: 'sfizz-wasm',
    name: 'sfizz Headless SFZ Sample Engine (libsfizz)',
    license: 'BSD-2-Clause',
    copyright: 'Copyright © Paul Ferrand and SFZTools contributors.',
    sourceUrl: 'https://github.com/signalsandsorcery/sfizz-wasm-headless/tree/3cf38ada38da98d66fe3125efe5b36d110d952b2',
    licenseUrl: 'https://opensource.org/licenses/BSD-2-Clause',
    notes: 'Release wasm-v0.1.0 (3cf38ada). Headless SFZ engine compiled with permissive audio readers only.',
  },
  {
    id: 'obxf-wasm',
    name: 'OB-Xf Analog Polysynth (Unofficial Headless WebAssembly Port)',
    license: 'GPL-3.0-or-later',
    copyright: 'Copyright © Vadim Filatov, discoDSP, Surge Synth Team and contributors.',
    sourceUrl: 'https://github.com/signalsandsorcery/obxf-wasm-headless/tree/f4b61e143e28ae5f5ec2957670e3f337d9724863',
    licenseUrl: 'https://www.gnu.org/licenses/gpl-3.0.html',
    notes: 'Release wasm-v0.1.0 (f4b61e14). Headless WebAssembly build distributed WITHOUT ANY WARRANTY under GNU GPL v3.0 or later.',
    disclaimer: 'Independent headless WebAssembly port — not affiliated with or endorsed by the Surge Synth Team or Oberheim.',
  },
  {
    id: 'airwindows-wasm',
    name: 'Airwindows Studio Effects Collection',
    license: 'MIT',
    copyright: 'Copyright © Chris Johnson (Airwindows).',
    sourceUrl: 'https://github.com/signalsandsorcery/airwindows-wasm-headless/tree/fac6a155b9ee653e91aed2ffd5d1e3b1fd012c61',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    notes: 'Release wasm-v0.1.0 (fac6a155). Standalone MIT-licensed studio console, saturation, dynamics, modulation, and reverb DSP.',
  },
  {
    id: 'cloudseed-wasm',
    name: 'CloudSeed Algorithmic Shimmer Reverb',
    license: 'MIT',
    copyright: 'Copyright © Valdemar Erlingsson.',
    sourceUrl: 'https://github.com/signalsandsorcery/cloudseed-wasm-headless/tree/ffb134aedf01a96838ad7a25d125a84733bc49bc',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    notes: 'Release wasm-v0.1.0 (ffb134ae). Headless WebAssembly port of the MIT algorithmic ambient/shimmer reverb DSP.',
  },
  {
    id: 'signalsmith-stretch-wasm',
    name: 'Signalsmith Stretch Pitch & Time Engine',
    license: 'MIT',
    copyright: 'Copyright © Signalsmith Audio Ltd.',
    sourceUrl: 'https://github.com/signalsandsorcery/signalsmith-stretch-wasm/tree/914f301f85e9a0681e2494d7ffd21e094580c55b',
    licenseUrl: 'https://opensource.org/licenses/MIT',
    notes: 'Release wasm-v0.1.0 (914f301f). Headless WebAssembly polyphonic stereo pitch-shifting and time-stretching DSP.',
  },
];

interface OpenSourceNoticesSectionProps {
  onOpenUrl: (url: string) => void;
}

export const OpenSourceNoticesSection: React.FC<OpenSourceNoticesSectionProps> = ({ onOpenUrl }) => {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="pt-2 border-t border-sas-border/70 space-y-2" data-testid="open-source-notices-section">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          data-testid="open-source-notices-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="text-xs text-left text-sas-accent hover:text-sas-accent-hover hover:underline transition-colors"
        >
          {expanded ? 'Hide Open-Source Synthesizers & DSP Licenses' : 'Open-Source Synthesizers & DSP Licenses'}
        </button>
        <button
          type="button"
          data-testid="open-source-notices-external"
          onClick={() => onOpenUrl('https://signalsandsorcery.com/open-source-notices/')}
          className="text-[11px] text-sas-muted hover:text-sas-text hover:underline transition-colors shrink-0"
        >
          Full Web Notices ↗
        </button>
      </div>

      {expanded && (
        <div
          data-testid="open-source-notices-list"
          className="space-y-2.5 max-h-64 overflow-y-auto pr-1 pt-1"
        >
          <p className="text-[11px] text-sas-muted leading-relaxed">
            Signals &amp; Sorcery Lab is open-source software licensed under{' '}
            <strong className="text-sas-text">GPL-3.0-only</strong>, built over the{' '}
            <strong className="text-sas-text">MIT</strong> Signals &amp; Sorcery Grimoire Rust audio toolkit.
            Headless WebAssembly synthesizers and DSP modules carry their own licenses and corresponding-source links below:
          </p>
          {OPEN_SOURCE_SYNTH_AND_DSP_NOTICES.map((item) => (
            <div
              key={item.id}
              data-testid={`oss-notice-${item.id}`}
              className="p-2.5 rounded-md bg-sas-panel border border-sas-border/80 space-y-1"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-sas-text">{item.name}</span>
                <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-sas-brass/10 text-sas-brass border border-sas-brass/30 shrink-0">
                  {item.license}
                </span>
              </div>
              <p className="text-[11px] text-sas-muted">{item.copyright}</p>
              <p className="text-[11px] text-sas-muted">{item.notes}</p>
              {item.disclaimer && (
                <p className="text-[11px] text-sas-brass/90">{item.disclaimer}</p>
              )}
              <div className="flex items-center gap-3 pt-0.5">
                <button
                  type="button"
                  onClick={() => onOpenUrl(item.sourceUrl)}
                  className="text-[11px] text-sas-accent hover:underline"
                >
                  Corresponding Source ↗
                </button>
                <button
                  type="button"
                  onClick={() => onOpenUrl(item.licenseUrl)}
                  className="text-[11px] text-sas-muted hover:text-sas-text hover:underline"
                >
                  License Text ↗
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default OpenSourceNoticesSection;
