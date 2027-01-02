/** The arrangement on the music site by command. The work is done by the core handlers (core/core-song-publish.ts). */
import type { ToolDefinition } from '../../shared/types/tool-registry.types';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';
import { requireProjectAsync } from './lib/prerequisites';

/** What an older project answers. */
const older = (name: string): ToolDefinition['handler'] => async () => {
  const project = await requireProjectAsync(name);
  return project.ok ? legacyArrangementRefusal(name) : project.errorResult;
};
const common = { scope: 'project', deferLoading: true } as const;

export const songPublishTools: ToolDefinition[] = [
  {
    ...common, name: 'list_published_songs', readOnly: true, handler: older('list_published_songs'),
    description: `The songs that were published to the music site from this project on this computer, each with its link and whether it plays.
OUTPUTS: { changes: { songs: [{ id, title, link, publishedAt, listed, state: live | checking | refused | gone, or null with problem when the site could not be asked, why (what the site found in a refused song) }], signedIn, now: { seconds, transitions } (the song as it would be published now) } }.`,
    inputSchema: { type: 'object', properties: {} },
    cli: { command: 'list-published-songs', examples: ['sas run list_published_songs'] },
  },
  {
    ...common, name: 'publish_song', irreversible: true, asyncJob: true, uiReload: false, emits: [], handler: older('publish_song'),
    emitsNone: 'The song goes to the music site and the list of songs is kept beside the project: no project state changes.',
    description: `Publish the arrangement to the Signals & Sorcery music site, as it sounds, with the chosen transitions. The user is asked first. A job: wait_for_job, cancel_job.
INPUTS: title (default: the project's name), everybody (true: shown to everybody on the music site; false: only people with the link, as a new song is without it). A song that was published before keeps what you do not name.
OUTPUTS: { changes: { song: { id, title, link, publishedAt, listed }, again (the same song was published before and keeps its link) } }.
The site takes 64 MB and at most 30 minutes. Nothing is sent before the song is whole.`,
    inputSchema: { type: 'object', properties: {
      title: { type: 'string', description: "The song's title on the site" },
      everybody: { type: 'boolean', description: 'true: show it to everybody on the music site; false: only people with the link. Name it only when the user said so' },
    } },
    cli: { command: 'publish-song', examples: ['sas run publish_song', 'sas run publish_song -p title="Night Drive" -p everybody=true'] },
  },
  {
    ...common, name: 'take_down_song', irreversible: true, uiReload: false, emits: [], handler: older('take_down_song'),
    emitsNone: 'The song goes away from the music site and from the list beside the project: no project state changes.',
    description: `Take a published song down from the music site: its link stops working. The user is asked first. There is no Undo; publishing the song again gives it a link.
INPUTS: id (from list_published_songs).
OUTPUTS: { changes: { removed } }.`,
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Id of a published song' } }, required: ['id'] },
    cli: { command: 'take-down-song', examples: ['sas run take_down_song -p id=<id>'] },
  },
  {
    ...common, name: 'update_song_glyphs', irreversible: true, uiReload: false, emits: [], handler: older('update_song_glyphs'),
    emitsNone: 'Only the pictures of the song on the music site change: no project state changes.',
    description: `Show a published song on the music site with the Glyphs that its scenes have in the project now. The user is asked first. Nothing is uploaded again: the sound, the link and the number of plays stay.
INPUTS: id (from list_published_songs), reset (true: back to the Glyphs that the music site makes by itself).
OUTPUTS: { changes: { id, scenes (how many Glyphs were sent), reset } }.`,
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Id of a published song' },
      reset: { type: 'boolean', description: "true: back to the music site's own Glyphs" },
    }, required: ['id'] },
    cli: { command: 'update-song-glyphs', examples: ['sas run update_song_glyphs -p id=<id>', 'sas run update_song_glyphs -p id=<id> -p reset=true'] },
  },
];
