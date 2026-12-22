/**
 * play_scene tool — registry-facing wrapper.
 */

import type { ToolDefinition, OperationResult } from '../../shared/types/tool-registry.types';
import { runPlayScene, type PlaySceneInput } from './play-scene';

export const playSceneTool: ToolDefinition = {
  name: 'play_scene',
  cli: {
    command: 'scene play',
    examples: [
      'sas scene play',
      'sas scene play --scene-id Verse',
      'sas run play_scene -p sceneId=Verse',
    ],
  },
  description: `Start transport playback on the composition deck (loop-a). Gates on project-bound, scene-exists, scene-has-tracks before playing so the agent gets a clean error if any prerequisite is missing.

WHEN TO USE: User asks to play ("play it", "let's hear it", "start", "go"). Optionally pass sceneName to play a specific scene. Preferred over dsl_play when the agent wants the semantic suggestion envelope for missing prerequisites.
WHEN NOT TO USE: For just toggling transport without scene activation, dsl_play is lighter. Deck B (deck="main", the performance deck) is retired (D-674): it is refused with DECK_B_RETIRED.
INPUTS: sceneId or sceneName="Verse" (name or id, optional — defaults to the active scene; an unknown scene is refused), deck="preview" (optional, default "preview" = loop-a).
OUTPUTS: success → { changes: { playing: true, sceneId, sceneName, deck }, events: [scene:activated] }. Failure → { suggestion } pointing at the fix (no-project, no-scene, no-tracks, bad sceneName with availableScenes).`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description: 'The scene to play: its id or name. Wins over sceneName.',
      },
      sceneName: {
        type: 'string',
        description: 'Scene name or engine id. Defaults to the active scene.',
      },
      deck: {
        type: 'string',
        enum: ['preview'],
        description:
          'Which deck to play on. "preview" (default) = loop-a, the live composition deck. "main" (Deck B) is retired (D-674) and refused with DECK_B_RETIRED.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const input: PlaySceneInput = {
      sceneName: (params.sceneId ?? params.sceneName) as string | undefined,
      deck: params.deck as 'preview' | 'main' | undefined,
    };
    return runPlayScene(input);
  },
};
