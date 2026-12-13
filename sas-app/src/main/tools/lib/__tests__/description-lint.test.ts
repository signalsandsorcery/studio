/**
 * Description lint — the live meta-test.
 *
 * Iterates every tool registered in register-all-tools.ts and asserts its
 * description conforms to the 4-section template from Section 23.6.
 *
 * Tools on the KNOWN_PENDING allowlist (src/main/tools/lib/tool-description.ts)
 * are exempt during the migration; add new tools to the allowlist ONLY if
 * you're deliberately deferring the description work.
 *
 * This test mocks audio-engine / DB dependencies so it can import every tool
 * file cleanly in the Jest environment.
 */

// Mock everything the tool files transitively import so the registry can be
// enumerated without booting the engine or DB.
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
}));
jest.mock('../../../../audio-engine/plugin-utils', () => ({
  getPluginIndexSafe: jest.fn(),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../../../../music-engine/services/engine-preset-service', () => ({
  enginePresetService: {},
}));
jest.mock('../../../../music-engine/services/note-range-analyzer', () => ({
  buildPresetCategory: jest.fn(),
}));
jest.mock('../../../services/track-service', () => ({
  createTrackWithEngine: jest.fn(),
}));
jest.mock('../../../services/scene-service', () => ({
  createSceneWithEngine: jest.fn(),
  deleteSceneWithEngine: jest.fn(),
  getSceneBars: jest.fn(),
  setSceneBars: jest.fn(),
  dbSceneIdFromAnyId: jest.fn(),
  ALLOWED_SCENE_BARS: [2, 4, 8],
}));
jest.mock('../../../services/llm-service', () => ({
  getLLMService: jest.fn(),
}));
jest.mock('../../../services/fx-toggle-service', () => ({
  toggleFx: jest.fn(),
  getFxState: jest.fn(),
  getFxDetailState: jest.fn(),
  isValidFxCategory: jest.fn(),
}));
jest.mock('../../../tracking/midi-generation-tracker', () => ({
  midiGenerationTracker: {},
}));

import { validateToolDescription, isKnownPending } from '../tool-description';
import { sceneTools } from '../../scene-operations';
import { transportTools } from '../../transport-controls';
import { trackTools } from '../../track-operations';
import { midiGenerationTools } from '../../generation-midi-tools';
import { fxChainTools } from '../../fx-chain-tools';
import { rackTools } from '../../rack-operations';
import { projectTools } from '../../project-tools';
import { musicalContextTools } from '../../musical-context-tools';
import { exportTools } from '../../export-audio';
import { sampleTools } from '../../sample-tools';
import type { ToolDefinition } from '../../../../shared/types/tool-registry.types';

const allTools: ToolDefinition[] = [
  ...sceneTools,
  ...transportTools,
  ...trackTools,
  ...midiGenerationTools,
  ...fxChainTools,
  ...rackTools,
  // Phase 1d — these ship with full 4-section descriptions from day one
  ...projectTools,
  ...musicalContextTools,
  ...exportTools,
  ...sampleTools,
];

describe('description lint — every tool conforms to the 4-section template', () => {
  it('imports a non-empty registry (sanity)', () => {
    expect(allTools.length).toBeGreaterThan(10);
  });

  it.each(allTools.map((t) => [t.name, t.description]))(
    '%s passes the description validator (or is on the KNOWN_PENDING allowlist)',
    (name, description) => {
      if (isKnownPending(name as string)) {
        // Explicitly deferred — skip enforcement but report so we keep
        // visibility on the debt.
        console.warn(`[description-lint] SKIP: ${name} is on KNOWN_PENDING`);
        return;
      }
      const result = validateToolDescription(description as string);
      if (!result.valid) {
        throw new Error(
          `Tool "${name}" description is missing sections: [${result.missingSections.join(', ')}].\n` +
          `Copy this template into its definition:\n\n${result.template}\n\n` +
          `If this tool is a known-deferred migration, add "${name}" to KNOWN_PENDING in ` +
          `src/main/tools/lib/tool-description.ts.`
        );
      }
      expect(result.valid).toBe(true);
    }
  );
});
