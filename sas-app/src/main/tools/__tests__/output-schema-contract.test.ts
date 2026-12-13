/**
 * Output schema contract — drift detector for declared outputSchemas.
 *
 * Static-only checks (no engine, no DB):
 *   1. The schema is well-formed: every key in `required` is also in
 *      `properties`, and `properties` is a non-empty record.
 *   2. Source-presence sanity: each `required` output key appears as a
 *      literal identifier in the file that defines the tool. This is a
 *      cheap drift detector — if a handler is renamed (`sceneId` →
 *      `engineSceneId`) but the schema isn't updated, the test fails.
 *      Not a runtime contract guarantee; that needs the engine.
 *
 * New tools that declare an outputSchema get added to TOOLS_UNDER_TEST
 * with their source-file path. The test loop does the rest.
 */

import * as fs from 'fs';
import * as path from 'path';

import { scene_create } from '../scene-operations';
import { dsl_track_create, dsl_track_rename } from '../track-operations';
import { dsl_generate_midi, dsl_generate_drums } from '../generation-midi-tools';
import { composeSceneTool } from '../../workflows/compose-scene-tool';
import type { ToolDefinition } from '../../../shared/types/tool-registry.types';

interface ToolFixture {
  tool: ToolDefinition;
  /** Absolute path to the source file containing the handler. */
  sourceFile: string;
}

const TOOLS_UNDER_TEST: ToolFixture[] = [
  {
    tool: scene_create,
    sourceFile: path.resolve(__dirname, '../scene-operations.ts'),
  },
  {
    tool: dsl_track_create,
    sourceFile: path.resolve(__dirname, '../track-operations.ts'),
  },
  {
    tool: dsl_track_rename,
    sourceFile: path.resolve(__dirname, '../track-operations.ts'),
  },
  {
    tool: dsl_generate_midi,
    sourceFile: path.resolve(__dirname, '../generation-midi-tools.ts'),
  },
  {
    tool: dsl_generate_drums,
    sourceFile: path.resolve(__dirname, '../generation-midi-tools.ts'),
  },
  {
    tool: composeSceneTool,
    sourceFile: path.resolve(__dirname, '../../workflows/compose-scene.ts'),
  },
];

describe('outputSchema contract — well-formedness + source presence', () => {
  for (const { tool, sourceFile } of TOOLS_UNDER_TEST) {
    describe(tool.name, () => {
      const schema = tool.outputSchema;

      it('declares an outputSchema', () => {
        expect(schema).toBeDefined();
        expect(schema!.type).toBe('object');
        expect(schema!.properties).toBeDefined();
        expect(Object.keys(schema!.properties ?? {}).length).toBeGreaterThan(0);
      });

      it('every required key is also in properties', () => {
        const props = new Set(Object.keys(schema!.properties ?? {}));
        for (const k of schema!.required ?? []) {
          expect(props.has(k)).toBe(true);
        }
      });

      it('every required key appears in the handler source file', () => {
        const src = fs.readFileSync(sourceFile, 'utf8');
        for (const k of schema!.required ?? []) {
          // Match `key:` or `'key':` or `"key":` — covers all ways a handler
          // would write the key into `changes: { ... }`.
          const re = new RegExp(`(^|[^A-Za-z0-9_])(['"]?)${k}\\2\\s*:`, 'm');
          expect(re.test(src)).toBe(true);
        }
      });
    });
  }
});
