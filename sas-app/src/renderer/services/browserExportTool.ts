/**
 * `export_audio` for an agent on Web: the Scenes list's Export under Desktop's name, with Desktop's inputs and answers
 * (main/tools/core/core-export-handlers.ts). A browser decides where a download goes, so of `output` only the file name is
 * used, nothing is overwritten, and the answer comes when the file is made instead of as a job.
 */
import { resolveScene } from '../../main/services/entity-resolver';
import type { PluginAppTool, PluginAppToolResult } from '../../shared/types/plugin-sdk.types';
import { exportSceneFile, type SceneExportHost } from './browserSceneExport';

export const EXPORT_TOOL: PluginAppTool = {
  name: 'export_audio',
  description: 'Save a scene as a WAV file (24-bit stereo) in the browser\'s download folder. The file holds the scene\'s bars once, with the mix, effects and curves. Muted tracks are in it, as on Desktop: leave a track out with excludeTrackIds.',
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      output: { type: 'string', description: 'File name, for example verse.wav. Of a path, only the last part is used. The browser adds a number when the name is taken.' },
      sceneName: { type: 'string', description: 'Scene name or id. Defaults to the active scene.' },
      excludeTrackIds: { type: 'array', items: { type: 'string' }, description: 'Track ids to leave out. At least one track must remain.' },
    },
    required: ['output'],
  },
};

export interface ExportToolHost extends SceneExportHost {
  scenes(): { active: string | null; all: ReadonlyArray<{ id: string; name: string }> };
}

type Answer = PluginAppToolResult & { changes?: Record<string, unknown> };
const action = EXPORT_TOOL.name;
const refused = (error: string, message: string, changes?: Record<string, unknown>): Answer => ({ success: false, action, error, message, changes, data: changes });

/** The scene the words name, by Desktop's resolver, or the active one. More than one is asked back, never guessed. */
function sceneNamed(host: ExportToolHost, words: string): { id: string; name: string } | Answer {
  const { active, all } = host.scenes();
  if (!words) return all.find(({ id }) => id === active) ?? refused('no_scene', 'The project has no scene open: pass sceneName');
  const found = resolveScene({ selector: words }, all.map(({ id, name }) => ({ id, name })));
  if (found.status === 'ambiguous') {
    const names = (found.candidates ?? []).map(({ candidate }) => `${candidate.name} (${candidate.id})`).join(', ');
    return refused('clarification_needed', `"${words}" could be: ${names}. Pass the id.`);
  }
  return all.find(({ id }) => id === found.match?.id) ?? refused('scene_not_found', `Scene not found: ${words}`);
}

export async function runExportTool(host: ExportToolHost, raw: unknown): Promise<Answer> {
  const params: Readonly<Record<string, unknown>> = raw !== null && typeof raw === 'object' ? { ...raw } : {};
  const file = typeof params.output === 'string' ? params.output.trim().split(/[\\/]/).pop()?.replace(/\.wav$/i, '') : '';
  if (!file) return refused('missing_output', 'export_audio needs output: a file name, for example verse.wav');
  const { excludeTrackIds: left = [] } = params;
  if (!Array.isArray(left) || !left.every((id): id is string => typeof id === 'string')) return refused('bad_exclude', 'excludeTrackIds must be a list of track ids');
  const scene = sceneNamed(host, typeof params.sceneName === 'string' ? params.sceneName.trim() : '');
  if ('success' in scene) return scene;
  const reply = await exportSceneFile(host, { sceneId: scene.id, defaultFilename: file, excludeTrackIds: left });
  if (!reply.success) return refused('export_failed', reply.error, reply.track && { trackId: reply.track.id, trackName: reply.track.name });
  const changes = { sceneName: scene.name, outputPath: reply.filePath, ...reply.file, excludedTrackIds: left.length };
  return { success: true, action, message: `Exported '${scene.name}' as ${reply.filePath} (${reply.file.durationSeconds.toFixed(1)}s, ${reply.file.fileSizeBytes} bytes)`, changes, data: changes };
}
