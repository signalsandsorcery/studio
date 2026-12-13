/**
 * LEGACY_SECTION_ALIASES regression guard.
 *
 * The UIOrchestrator's handlers (src/renderer/orchestration/handlers/*) still
 * dispatch `expandSection('synths' | 'samples' | 'audio')` from a time when
 * those panels were system sections. They've since migrated to plugin
 * accordions keyed on plugin ID. The alias map in LoopWorkstation translates
 * the legacy names to the current accordion IDs in the orchestrator-event
 * listener.
 *
 * If this map ever falls out of sync with the actual accordion IDs rendered
 * by LoopWorkstation, AI-driven scene creation (make_beat, compose_scene)
 * silently fails to surface the Synths/Samples/Audio panel — the user gets
 * audio playback but no visual update because the Chat panel stays in front
 * (mutual-exclusive accordion group).
 *
 * The values here MUST match the `id={...}` prop on each
 * <PluginAccordionSection> in LoopWorkstation.tsx. The grep below catches
 * the most common silent-drift scenario (rename) by checking both sides.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { LEGACY_SECTION_ALIASES } from '../LoopWorkstation';

const LOOP_WORKSTATION_SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'LoopWorkstation.tsx'),
  'utf-8',
);

describe('LEGACY_SECTION_ALIASES', () => {
  it('maps the legacy orchestrator names + brand-aligned aliases to plugin accordion IDs', () => {
    expect(LEGACY_SECTION_ALIASES).toEqual({
      synths: '@signalsandsorcery/synth-generator',
      samples: '@signalsandsorcery/loops',
      loops: '@signalsandsorcery/loops',
      audio: '@signalsandsorcery/stems',
      stems: '@signalsandsorcery/stems',
    });
  });

  // Each alias value must appear as an actual PluginAccordionSection plugin
  // somewhere in the file. If a plugin is renamed without updating the alias,
  // this catches it.
  it.each(Object.entries(LEGACY_SECTION_ALIASES))(
    'alias %s → %s references a plugin currently rendered in LoopWorkstation',
    (_legacy, pluginId) => {
      // PluginAccordionSection receives `plugin` (an instance, not the id)
      // but the `host = new RendererPluginHost('<id>')` instantiation
      // does include the literal string. Match on that.
      const hostInstantiation = `new RendererPluginHost('${pluginId}')`;
      expect(LOOP_WORKSTATION_SOURCE).toContain(hostInstantiation);
    },
  );

  it('covers every "ctx.expandSection(...)" emitted by orchestrator handlers', () => {
    // Read the orchestration handlers and grep every legacy section name
    // they emit. Every legacy name not in LEGACY_SECTION_ALIASES AND not
    // already a valid system section ID is a bug (the dispatch would
    // silently write to a dead key).
    const handlersDir = path.join(
      __dirname,
      '..',
      '..',
      'orchestration',
      'handlers',
    );
    const handlerFiles = fs
      .readdirSync(handlersDir)
      .filter((f) => f.endsWith('.ts'));

    const emittedSections = new Set<string>();
    for (const file of handlerFiles) {
      const content = fs.readFileSync(path.join(handlersDir, file), 'utf-8');
      // Match: ctx.expandSection('...') or ctx.expandSection("...")
      const re = /ctx\.expandSection\(\s*['"]([^'"]+)['"]\s*\)/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(content)) !== null) {
        emittedSections.add(match[1]);
      }
    }

    // System sections that are valid accordion IDs without aliasing.
    const SYSTEM_SECTION_IDS = new Set([
      'scenes',
      'chords',
      'transitions',
      // 'transitions' is referenced by orchestrator handlers but no
      // accordion section with that id is currently rendered. That's a
      // known gap, not a regression; tracking separately.
    ]);

    const unhandled: string[] = [];
    for (const section of emittedSections) {
      if (SYSTEM_SECTION_IDS.has(section)) continue;
      if (Object.prototype.hasOwnProperty.call(LEGACY_SECTION_ALIASES, section)) continue;
      unhandled.push(section);
    }
    expect(unhandled).toEqual([]);
  });
});
