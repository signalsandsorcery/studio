/** The film of the song by command: what the Video tab does. The work is done by the core handlers (core/core-song-visuals.ts). */
import type { ToolDefinition } from '../../shared/types/tool-registry.types';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';

/** What an older project answers. */
const older = (name: string): ToolDefinition['handler'] => async () => {
  const project = await requireProjectAsync(name);
  return project.ok ? legacyArrangementRefusal(name) : project.errorResult;
};
const common = { scope: 'project', deferLoading: true } as const;
const OUT = '{ changes: { film: { fileName, width, height, durationMs, bytes } or null, joinStyle, baseAddress, packFolder, files, scenes: [{ sceneId, name, bars, startMs, lengthMs, clip: { film, inMs, outMs, overflow, ownClip } or null }], strayClips } }';

export const songVisualsTools: ToolDefinition[] = [
  {
    ...common, name: 'song_visuals_get', readOnly: true, handler: older('song_visuals_get'),
    description: `The film of the open song: the scenes as they will be published, each with its place in the song and the clip it shows, and where the ready files are.
OUTPUTS: ${OUT}. strayClips are clips whose part of the arrangement moved or is gone: they are left out of the song until song_visuals_update lays the film along the song again. An empty baseAddress means the song is exported and published without its pictures.`,
    inputSchema: { type: 'object', properties: {} },
    cli: { command: 'song-visuals-get', examples: ['sas run song_visuals_get'] },
  },
  {
    ...common, name: 'song_visuals_set_film', asyncJob: true, uiReload: false, emits: [], handler: older('song_visuals_set_film'),
    emitsNone: 'The ready film, stills and loops are kept in a folder beside the project: no project state changes.',
    description: `Give the open song a film that was cut to the whole song: it is made ready for players (at most 1280x720, 24 pictures a second, no sound), and every scene gets the stretch that plays under it, a still and a short loop. It replaces the pictures the song had. With sceneId, that scene alone gets the file as a clip of its own, from the file's start. A job: wait_for_job, cancel_job.
INPUTS: path (the whole path of one video file on this computer), sceneId (from song_visuals_get; optional).
OUTPUTS: ${OUT}.
A song without a film shows its glyphs as before. The film is not in the song file: say with song_visuals_update where its files will stand.`,
    inputSchema: { type: 'object', properties: {
      path: { type: 'string', description: 'Whole path of a video file (mp4, mov, m4v, webm, mkv)' },
      sceneId: { type: 'string', description: 'Only this scene gets the file, as a clip of its own' },
    }, required: ['path'] },
    cli: { command: 'song-visuals-set-film', examples: ['sas run song_visuals_set_film -p path=/films/night.mov', 'sas run song_visuals_set_film -p path=/films/bridge.mov -p sceneId=scene-2'] },
  },
  {
    ...common, name: 'song_visuals_update', asyncJob: true, uiReload: false, emits: [], handler: older('song_visuals_update'),
    emitsNone: 'The storyboard and its stills are kept in a folder beside the project: no project state changes.',
    description: `Change the film of the open song: where its files will stand, how one scene's picture goes over into the next, and the stretch of film a scene shows. What you do not name stays. A clip that moves gets a fresh still and loop. A job: wait_for_job, cancel_job.
INPUTS: baseAddress (an https address or a folder beside the song's page; empty: the song goes out without pictures), joinStyle (dissolve | cut), clips ({ sceneId: { inMs, outMs, overflow: crossfade-loop | fit-rate } }, each part optional), layAlong (true: the song's film is laid along the song again, every scene from its own place; clips of their own are dropped).
OUTPUTS: ${OUT}.`,
    inputSchema: { type: 'object', properties: {
      baseAddress: { type: 'string', description: 'Where the files of the pack folder will stand when the song is published' },
      joinStyle: { type: 'string', enum: ['dissolve', 'cut'] },
      clips: { type: 'object', description: 'By sceneId: { inMs, outMs, overflow }', additionalProperties: { type: 'object', properties: {
        inMs: { type: 'number' }, outMs: { type: 'number' }, overflow: { type: 'string', enum: ['crossfade-loop', 'fit-rate'] },
      } } },
      layAlong: { type: 'boolean', description: 'Lay the film along the song again' },
    } },
    cli: { command: 'song-visuals-update', examples: ['sas run song_visuals_update -p baseAddress=https://media.example.org/night', 'sas run song_visuals_update -p layAlong=true'] },
  },
  {
    ...common, name: 'song_visuals_clear', irreversible: true, uiReload: false, emits: [], handler: older('song_visuals_clear'),
    emitsNone: 'The folder of ready files beside the project is emptied: no project state changes.',
    description: `Take the pictures of the open song away: the ready film, stills and loops are deleted from the folder beside the project, and the song shows its glyphs again. The film files you gave are not touched. There is no Undo; song_visuals_set_film makes them again.
OUTPUTS: ${OUT}.`,
    inputSchema: { type: 'object', properties: {} },
    cli: { command: 'song-visuals-clear', examples: ['sas run song_visuals_clear'] },
  },
  {
    ...common, name: 'song_visuals_check_address', readOnly: true, handler: older('song_visuals_check_address'),
    description: `Ask the address where the open song's picture files will stand whether they are there: each file of the pack folder is asked for once (no file is read, nothing is sent but the requests), and the answer says which are missing, which did not answer, and which the server does not let the music site show on its stage (no Access-Control-Allow-Origin header). Only an https baseAddress can be asked; a folder beside the song's page exists only once the song is published. It changes nothing and stops nothing: a song can be published with files missing, and then shows its glyphs where they are.
OUTPUTS: { changes: { ok, baseAddress, files, missing: [{ file, status }], unshared: [file], unreachable: [{ file, why }] } }; the message says it in words.`,
    inputSchema: { type: 'object', properties: {} },
    cli: { command: 'song-visuals-check-address', examples: ['sas run song_visuals_check_address'] },
  },
];
