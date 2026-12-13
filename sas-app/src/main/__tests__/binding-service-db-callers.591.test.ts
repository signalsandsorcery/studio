/**
 * #591 ProjectBindingService step 1 (linux-a's call sites): these files no longer call the binding service's
 * retired-DB methods. The service binds no project once the music DB is retired (D-672), so each call answered a
 * fixed value (or refused); each site now answers that value itself. A call coming back would read or write the
 * retired store again, and shrinking the service to its in-memory binding (step 3) needs this grep at 0.
 */
import * as fs from 'fs';
import * as path from 'path';

const DB_METHODS = [
  'getSceneTracks', 'saveTrackMidiData', 'saveTrackToDatabase', 'saveTrackUIState', 'getTrackPresetState',
  'saveTrackPresetState', 'getTrackMidiData', 'getSceneMusicalContext', 'createScene', 'deleteScene',
  'switchActiveScene', 'getProjectScenes', 'listScenesInCurrentProject', 'saveChordProgression',
  'saveSceneContractPrompt', 'saveSceneGenre', 'findSceneByAnySelector', 'saveTrackMidiAndPreset', 'saveFxPresetData',
  'setSceneGenre', 'getAudioTracksForProject', 'deleteAudioTrackFromDatabase',
];

const FILES = [
  'main/ipc-handlers/tools-mcp.ts', 'main/ipc-handlers/track.ts',
  'main/services/anchor-mix-service.ts', 'main/services/bulk-add-service.ts', 'main/services/fx-toggle-service.ts',
  'main/services/midi-clip-write-service.ts', 'main/services/plugin-host-impl.ts',
  'main/services/plugin-host-mixins/scene-context.ts', 'main/services/scene-service.ts',
  'main/services/sibling-scene-context.ts', 'main/services/track-persistence-utils.ts',
  'main/services/track-reconciliation-service.ts', 'main/services/track-service.ts',
  'main/services/track-sound-apply.ts', 'main/services/transition-designer-service.ts',
  'main/services/undo-engine-applier.ts', 'main/tools/audio-texture-tools.ts', 'main/tools/audition-tools.ts',
  'main/tools/musical-context-tools.ts', 'main/tools/scene-operations.ts', 'main/workflows/compose-scene.ts',
  'main/workflows/compose-contract-tool.ts', 'main/workflows/play-scene.ts', 'main/ipc-handlers/deck.ts',
  'main/tools/sample-library-tools.ts',
];

// a binding-service receiver calling one of the methods: the service itself, or any local alias of it (a cast such as
// `const svc = projectBindingService as unknown as Slice` hid one caller from a plain grep)
function receivers(src: string): string[] {
  const aliases = [...src.matchAll(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*projectBindingService\b/g)].map((m) => m[1]);
  return ['projectBindingService', 'bindingService', 'binding', ...aliases];
}
const callRe = (src: string): RegExp =>
  new RegExp(`\\b(?:${receivers(src).join('|')})\\s*\\??\\.\\s*(${DB_METHODS.join('|')})\\s*\\(`);

describe('#591 step 1: linux-a call sites no longer call the binding service DB methods', () => {
  it.each(FILES)('%s', (rel) => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
    const call = callRe(src);
    const hits = src.split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => call.test(l));
    expect(hits).toEqual([]);
  });
});
