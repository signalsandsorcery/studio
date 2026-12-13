import { FX_PRESET_CONFIGS } from '../fx-presets';
import { FX_CATEGORIES } from '../../types/fx-toggle.types';
import type { FxCategory } from '../../types/fx-toggle.types';

describe('FX_PRESET_CONFIGS', () => {
  // ============================================================================
  // Structure validation
  // ============================================================================

  describe('structure validation', () => {
    it('has a config entry for every FX_CATEGORIES member', () => {
      const configKeys: string[] = Object.keys(FX_PRESET_CONFIGS);
      for (const category of FX_CATEGORIES) {
        expect(configKeys).toContain(category);
      }
      expect(configKeys.length).toBe(FX_CATEGORIES.length);
    });

    it('each config has exactly 5 presets', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        expect(config.presets).toHaveLength(5);
      }
    });

    it('each preset has name, shortLabel, and params fields', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        for (const preset of config.presets) {
          expect(preset).toHaveProperty('name');
          expect(preset).toHaveProperty('shortLabel');
          expect(preset).toHaveProperty('params');
        }
      }
    });

    it('each preset name is a non-empty string', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        for (const preset of config.presets) {
          expect(typeof preset.name).toBe('string');
          expect(preset.name.length).toBeGreaterThan(0);
        }
      }
    });

    it('each preset shortLabel is exactly 2 characters', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        for (const preset of config.presets) {
          expect(typeof preset.shortLabel).toBe('string');
          expect(preset.shortLabel).toHaveLength(2);
        }
      }
    });

    it('each preset params is a non-empty object with numeric values (or empty if xmlStateParams present)', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        for (const preset of config.presets) {
          const paramKeys: string[] = Object.keys(preset.params);
          const hasXmlStateParams = 'xmlStateParams' in preset && preset.xmlStateParams !== undefined;

          if (!hasXmlStateParams) {
            expect(paramKeys.length).toBeGreaterThan(0);
          }

          for (const key of paramKeys) {
            expect(typeof preset.params[key]).toBe('number');
          }
        }
      }
    });
  });

  // ============================================================================
  // Mix interpolation validation
  // ============================================================================

  describe('mix interpolation validation', () => {
    const validInterpolations: string[] = ['direct', 'gain-scale', 'ratio-scale'];

    it('each config has a valid mixInterpolation value', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        expect(validInterpolations).toContain(config.mixInterpolation);
      }
    });

    it('categories with mixParamName null use gain-scale or ratio-scale (unless mixXmlAttr)', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        if (config.mixParamName === null && !('mixXmlAttr' in config && config.mixXmlAttr)) {
          expect(['gain-scale', 'ratio-scale']).toContain(config.mixInterpolation);
        }
      }
    });

    it('categories with mixParamName set use direct interpolation', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        if (config.mixParamName !== null) {
          expect(config.mixInterpolation).toBe('direct');
        }
      }
    });
  });

  // ============================================================================
  // Specific category checks
  // ============================================================================

  describe('specific category checks', () => {
    it('EQ: mixInterpolation is gain-scale, mixParamName is null', () => {
      const eq = FX_PRESET_CONFIGS['eq' as FxCategory];
      expect(eq.mixInterpolation).toBe('gain-scale');
      expect(eq.mixParamName).toBeNull();
    });

    it('Compressor: mixInterpolation is ratio-scale, mixParamName is null', () => {
      const compressor = FX_PRESET_CONFIGS['compressor' as FxCategory];
      expect(compressor.mixInterpolation).toBe('ratio-scale');
      expect(compressor.mixParamName).toBeNull();
    });

    it('Reverb: mixParamName is Wet Level, mixInterpolation is direct', () => {
      const reverb = FX_PRESET_CONFIGS['reverb' as FxCategory];
      expect(reverb.mixParamName).toBe('Wet Level');
      expect(reverb.mixInterpolation).toBe('direct');
    });

    it('Delay: mixParamName is Mix proportion, mixInterpolation is direct', () => {
      const delay = FX_PRESET_CONFIGS['delay' as FxCategory];
      expect(delay.mixParamName).toBe('Mix proportion');
      expect(delay.mixInterpolation).toBe('direct');
    });

    it('Chorus: mixParamName is null, mixXmlAttr is mixProportion, mixInterpolation is direct', () => {
      const chorus = FX_PRESET_CONFIGS['chorus' as FxCategory];
      expect(chorus.mixParamName).toBeNull();
      expect(chorus.mixXmlAttr).toBe('mixProportion');
      expect(chorus.mixInterpolation).toBe('direct');
    });

    it('Phaser: mixParamName is null, mixXmlAttr is depth, mixInterpolation is direct', () => {
      const phaser = FX_PRESET_CONFIGS['phaser' as FxCategory];
      expect(phaser.mixParamName).toBeNull();
      expect(phaser.mixXmlAttr).toBe('depth');
      expect(phaser.mixInterpolation).toBe('direct');
    });
  });

  // ============================================================================
  // Preset names are unique within category
  // ============================================================================

  describe('preset names are unique within category', () => {
    it('no two presets in the same category have the same name', () => {
      for (const category of FX_CATEGORIES) {
        const config = FX_PRESET_CONFIGS[category];
        const names: string[] = config.presets.map((p): string => p.name);
        const uniqueNames: Set<string> = new Set(names);
        expect(uniqueNames.size).toBe(names.length);
      }
    });
  });

  // ============================================================================
  // Default dry/wet policy (per-category)
  // ============================================================================

  describe('default dry/wet policy', () => {
    it('every defaultDryWet (when set) is a number in [0, 1]', () => {
      for (const category of FX_CATEGORIES) {
        const { defaultDryWet } = FX_PRESET_CONFIGS[category];
        if (defaultDryWet !== undefined) {
          expect(typeof defaultDryWet).toBe('number');
          expect(defaultDryWet).toBeGreaterThanOrEqual(0);
          expect(defaultDryWet).toBeLessThanOrEqual(1);
        }
      }
    });

    it('EQ and compressor default to full strength (1.0)', () => {
      // These scale processing intensity, not a wet/dry blend — 30% would be inaudible.
      expect(FX_PRESET_CONFIGS.eq.defaultDryWet).toBe(1.0);
      expect(FX_PRESET_CONFIGS.compressor.defaultDryWet).toBe(1.0);
    });

    it('wet/modulation effects default to 30% wet', () => {
      for (const category of ['chorus', 'phaser', 'delay', 'reverb'] as const) {
        expect(FX_PRESET_CONFIGS[category].defaultDryWet).toBe(0.3);
      }
    });
  });

  // ============================================================================
  // Wet cap: no preset is more than 30% wet by default
  // ============================================================================

  describe('wet effects never exceed 30% by default', () => {
    it('every reverb preset Wet Level <= 0.30', () => {
      for (const preset of FX_PRESET_CONFIGS.reverb.presets) {
        expect(preset.params['Wet Level']).toBeLessThanOrEqual(0.3);
      }
    });

    it('every delay preset Mix proportion <= 0.30', () => {
      for (const preset of FX_PRESET_CONFIGS.delay.presets) {
        expect(preset.params['Mix proportion']).toBeLessThanOrEqual(0.3);
      }
    });

    it('every chorus preset mixProportion <= 0.30', () => {
      for (const preset of FX_PRESET_CONFIGS.chorus.presets) {
        expect(preset.xmlStateParams?.['mixProportion']).toBeLessThanOrEqual(0.3);
      }
    });
  });
});
