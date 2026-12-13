/**
 * Tool-description validator spec.
 *
 * Tests BEFORE implementation. The feature IS a test: every registered tool
 * description must conform to the 4-section template from Section 23.6 of the
 * design doc. The validator is pure, so its own tests are exhaustive; a
 * meta-test (in register-all-tools.test.ts) iterates the registry.
 *
 * Required template:
 *   {name}: {one-line summary}
 *
 *   WHEN TO USE: ...
 *   WHEN NOT TO USE: ...
 *   INPUTS: ...
 *   OUTPUTS: ...
 */

import { validateToolDescription } from '../tool-description';

const VALID = `
Enable/disable an FX category on a track.

WHEN TO USE: User asks to add/remove an effect on a specific track by name.
WHEN NOT TO USE: For batch FX across all tracks (use set_scene_fx).
INPUTS: track="Bass", category="reverb", enabled=true, preset=3 (1-5), dryWet=0.4
OUTPUTS: success → { changes: {...} } emits track:fx-changed. Failure → { suggestion }.
`.trim();

describe('validateToolDescription', () => {
  describe('valid descriptions', () => {
    it('accepts a description with all four sections in the right order', () => {
      const r = validateToolDescription(VALID);
      expect(r.valid).toBe(true);
      expect(r.missingSections).toEqual([]);
    });

    it('accepts descriptions where sections are separated by blank lines or not', () => {
      const compact = [
        'One-line summary.',
        'WHEN TO USE: x',
        'WHEN NOT TO USE: y',
        'INPUTS: z',
        'OUTPUTS: w',
      ].join('\n');
      expect(validateToolDescription(compact).valid).toBe(true);
    });

    it('accepts extra content after OUTPUTS (e.g. examples)', () => {
      const withExamples = VALID + '\n\nEXAMPLE: sas dsl_set_track_fx --track Bass --category reverb --enabled';
      expect(validateToolDescription(withExamples).valid).toBe(true);
    });

    it('is case-insensitive on section headers', () => {
      const mixed = VALID
        .replace('WHEN TO USE', 'When to use')
        .replace('WHEN NOT TO USE', 'WHEN not TO use')
        .replace('INPUTS', 'Inputs')
        .replace('OUTPUTS', 'Outputs');
      expect(validateToolDescription(mixed).valid).toBe(true);
    });
  });

  describe('missing sections', () => {
    it('reports missing WHEN TO USE', () => {
      const d = VALID.replace(/WHEN TO USE:.*\n/, '');
      const r = validateToolDescription(d);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toEqual(['WHEN TO USE']);
    });

    it('reports missing WHEN NOT TO USE', () => {
      const d = VALID.replace(/WHEN NOT TO USE:.*\n/, '');
      const r = validateToolDescription(d);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toEqual(['WHEN NOT TO USE']);
    });

    it('reports missing INPUTS', () => {
      const d = VALID.replace(/INPUTS:.*\n/, '');
      const r = validateToolDescription(d);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toEqual(['INPUTS']);
    });

    it('reports missing OUTPUTS', () => {
      const d = VALID.replace(/OUTPUTS:.*$/, '');
      const r = validateToolDescription(d);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toEqual(['OUTPUTS']);
    });

    it('reports multiple missing sections', () => {
      const d = 'Just a one-liner.';
      const r = validateToolDescription(d);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toContain('WHEN TO USE');
      expect(r.missingSections).toContain('WHEN NOT TO USE');
      expect(r.missingSections).toContain('INPUTS');
      expect(r.missingSections).toContain('OUTPUTS');
    });

    it('treats empty description as missing all four sections', () => {
      const r = validateToolDescription('');
      expect(r.valid).toBe(false);
      expect(r.missingSections.length).toBe(4);
    });
  });

  describe('edge cases', () => {
    it('does not match headers inside prose (e.g. "WHEN TO USE this correctly" in a sentence)', () => {
      // The header MUST be followed by a colon to count — otherwise
      // inline mentions would falsely pass.
      const tricky = `One-line.

This tool is useful WHEN TO USE matters.
`.trim();
      const r = validateToolDescription(tricky);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toContain('WHEN TO USE');
    });

    it('requires a colon after each header', () => {
      const noColon = VALID.replace('WHEN TO USE:', 'WHEN TO USE');
      const r = validateToolDescription(noColon);
      expect(r.valid).toBe(false);
      expect(r.missingSections).toContain('WHEN TO USE');
    });

    it('returns a helpful template in the error when invalid', () => {
      const r = validateToolDescription('Just a one-liner.');
      expect(r.valid).toBe(false);
      expect(r.template).toContain('WHEN TO USE:');
      expect(r.template).toContain('WHEN NOT TO USE:');
      expect(r.template).toContain('INPUTS:');
      expect(r.template).toContain('OUTPUTS:');
    });
  });

  describe('isKnownPending', () => {
    // The allowlist is the bootstrap mechanism. As of the Phase 1d sweep #3
    // (2026-04-14) it's EMPTY — every registered tool conforms to the
    // template. The API stays for future additions that might need to land
    // without an immediate description (rare).
    it('returns false for all existing tool names (allowlist is empty)', async () => {
      const { isKnownPending } = await import('../tool-description');
      // A sampling of tool names from across the registry — all should NOT
      // be on the pending list because they've all been migrated.
      expect(isKnownPending('scene_set_collapsed')).toBe(false);
      expect(isKnownPending('scene_create')).toBe(false);
      expect(isKnownPending('dsl_play')).toBe(false);
      expect(isKnownPending('rack_set_instrument')).toBe(false);
      expect(isKnownPending('export_audio')).toBe(false);
    });

    it('returns false for unknown tool names (they should fail the lint, not be silently skipped)', async () => {
      const { isKnownPending } = await import('../tool-description');
      expect(isKnownPending('this_tool_does_not_exist')).toBe(false);
    });
  });
});
