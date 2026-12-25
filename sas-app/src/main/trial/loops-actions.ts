/** What an agent and the `sas` command can do with loops from words: all that the panel does, with the same rules and refusals. */
import type { PluginHost, PluginSkill } from '../../shared/types/plugin-sdk.types';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { madeFrom } from '../../shared/audio/loops-from-words/cut';
import type { KeptLoop, LoopBatch, LoopMaker } from '../../shared/audio/loops-from-words/maker';
import { PANEL_ID } from '../../shared/audio/loops-from-words/name';
import { loopLengths, outdated, readSceneMusic, TOO_LONG, trackName, wishFor } from '../../shared/audio/loops-from-words/scene';
import { MOST_WORDS } from '../../shared/audio/loops-from-words/wish';
import { mkRemediation } from '../services/next-steps-engine';
import type { SkillHandler } from '../services/plugin-skill-handlers';

const LOOP_ID = { loopId: { type: 'string', description: 'A loop, as make_loops and list_loops name it.' } };

export const LOOP_SKILLS: readonly PluginSkill[] = [
  {
    id: 'make_loops',
    description: `Make loops of sound from words, for the active scene: its tempo, key, chords and length are sent along, and only loops that match them are offered.
WHEN TO USE: The user wants a loop, texture or layer of audio described in words, to go with the scene.
WHEN NOT TO USE: For notes that can be edited (use the drum, instrument or synth actions).
COST: Each call uses 1 of the audio generations of the day, also when nothing matches. Call it once for one wish, and never again without asking the user.
TIME: Usually under a minute, at most six.
INPUTS: words (required), bars (one of the lengths that go into the scene; left out: the longest), drums and voice (left out: neither).
OUTPUTS: { batchId, bars, loops: [{ loopId, notes }], missed: [{ loopId, notes }], left }. Nothing is placed: listen with listen_loop, then place one with use_loop.`,
    inputSchema: {
      type: 'object',
      properties: {
        words: { type: 'string', maxLength: MOST_WORDS, description: 'What the loop should sound like, such as "warm tape strings, slow swells".' },
        bars: { type: 'number', description: 'The length of the loop.' },
        drums: { type: 'boolean', description: 'Whether drums may be in it.' },
        voice: { type: 'boolean', description: 'Whether a voice may be in it.' },
      },
      required: ['words'],
    },
  },
  {
    id: 'list_loops',
    description: 'The loops made from words for the active scene, the newest first, with what was asked and measured, whether they still fit the scene, whether loops are being made now, and how many requests are left today. Changes nothing.',
    inputSchema: { type: 'object', properties: {} },
    isReadOnly: true,
  },
  {
    id: 'use_loop',
    description: 'Place a loop made from words in the active scene, on a new track that plays it for the whole length of the scene. One step for Undo. A loop that does not match the scene is refused.',
    inputSchema: { type: 'object', properties: LOOP_ID, required: ['loopId'] },
  },
  {
    id: 'listen_loop',
    description: 'Play a loop made from words, also one that does not match: with the scene when that is playing, else by itself. Without loopId, listening ends.',
    inputSchema: { type: 'object', properties: LOOP_ID },
    isReadOnly: true,
  },
  {
    id: 'delete_loops',
    description: 'Delete all loops that one request brought. Loops that were placed in a scene stay there. They cannot be brought back: ask the user first.',
    inputSchema: { type: 'object', properties: { batchId: { type: 'string', description: 'The request, as make_loops and list_loops name it.' } }, required: ['batchId'] },
  },
  {
    id: 'stop_making_loops',
    description: 'Stop waiting for the loops that are being made. The request may still count for today.',
    inputSchema: { type: 'object', properties: {} },
  },
];

export interface LoopActionsHost {
  maker: Pick<LoopMaker, 'make' | 'batches' | 'remove' | 'stop' | 'askUsage' | 'sound' | 'underWay' | 'left'>;
  listening: { start(id: string, wav: Uint8Array, bars: number): Promise<void>; stop(): Promise<void> };
  projectId(): string | null;
  place(sceneId: string, bars: number, name: string, batch: LoopBatch, loop: KeptLoop): Promise<void>;
}

const told = (loop: KeptLoop) => ({ loopId: loop.id, notes: [...loop.misses, ...loop.unknown, madeFrom(loop)].filter(Boolean), passes: loop.passes, measured: loop.measured });
const toldBatch = (batch: LoopBatch) => ({ batchId: batch.id, words: batch.words, bars: batch.bars, bpm: batch.bpm, at: batch.at, loops: batch.loops.map(told), missed: batch.missed.map(told) });

/** The handlers by the id of their action. */
export function loopActions({ maker, listening, projectId, place }: LoopActionsHost): Record<string, SkillHandler> {
  type Told = Omit<OperationResult, 'action'>;
  const refuse = (why: string, fix = 'Tell the user.'): Told => ({
    success: false, message: why, error: why, remediation: mkRemediation('validation_failed', { reason: why, fix, retryable: false }),
  });
  const action = (id: string, run: (params: Record<string, unknown>, host: PluginHost, where: { project: string; scene: string }) => Promise<Told>): [string, SkillHandler] => [id, async (params, host) => {
    const name = `plugin:${PANEL_ID}:${id}`;
    const [project, scene] = [projectId(), host.getActiveSceneId()];
    if (!project || !scene) return { ...refuse('No scene is active.', 'Open a project and activate a scene (scene_activate), then ask again.'), action: name };
    return { ...await run(params, host, { project, scene }), action: name };
  }];
  const find = async ({ project, scene }: { project: string; scene: string }, id: unknown): Promise<{ batch: LoopBatch; loop: KeptLoop; index: number } | null> => {
    for (const batch of await maker.batches(project, scene)) {
      for (const list of [batch.loops, batch.missed]) {
        const index = list.findIndex((loop) => loop.id === id);
        if (index >= 0) return { batch, loop: list[index]!, index };
      }
    }
    return null;
  };
  const UNKNOWN = ['There is no such loop for the active scene.', 'See list_loops for those there are, or activate the scene it was made for.'] as const;

  return Object.fromEntries([
    action('make_loops', async (params, host, { project, scene }) => {
      const music = await readSceneMusic(host);
      const { bars: sceneBars, bpm, timeSignature } = music.context;
      const lengths = loopLengths(sceneBars, bpm, timeSignature);
      if (!lengths.length) return refuse(TOO_LONG);
      const bars = params.bars === undefined ? lengths[0]! : Number(params.bars);
      if (!lengths.includes(bars)) return refuse(`A loop for this scene can have ${lengths.join(', ')} bars.`, 'Ask with one of these lengths, or leave bars out.');
      const reply = await maker.make(project, scene, wishFor(music, {
        words: typeof params.words === 'string' ? params.words : '', bars, drums: params.drums === true, voice: params.voice === true,
      }));
      if (!reply.ok) return refuse(reply.error);
      const { loops } = reply.data;
      return {
        success: true,
        message: loops.length ? `${loops.length} ${loops.length === 1 ? 'loop matches' : 'loops match'} the scene.` : 'None of the loops that came back matches the scene. They can be listened to; ask the user before making more.',
        changes: { ...toldBatch(reply.data), left: maker.left },
      };
    }),
    action('list_loops', async (_params, host, { project, scene }) => {
      const [music, batches] = await Promise.all([readSceneMusic(host), maker.batches(project, scene), maker.askUsage()]);
      return {
        success: true, message: batches.length ? `${batches.length} ${batches.length === 1 ? 'request' : 'requests'} for this scene.` : 'No loops were made for this scene yet.',
        changes: {
          batches: batches.map((batch) => ({ ...toldBatch(batch), doesNotFit: outdated(batch, music), sent: batch.sent, prompt: batch.prompt })),
          underWay: maker.underWay, left: maker.left,
        },
      };
    }),
    action('use_loop', async ({ loopId }, host, where) => {
      const found = await find(where, loopId);
      if (!found) return refuse(...UNKNOWN);
      const { batch, loop, index } = found;
      if (!batch.loops.includes(loop)) return refuse(`This loop does not match the scene. ${loop.misses.join(' ')}`.trim(), 'Use one of the loops that match.');
      const music = await readSceneMusic(host);
      const why = outdated(batch, music);
      if (why) return refuse(why, 'Make loops for the scene as it is now, if the user wants that.');
      const name = trackName(batch, index);
      await listening.stop();
      await place(where.scene, music.context.bars, name, batch, loop);
      return { success: true, message: `"${name}" plays in the scene.`, changes: { loopId, trackName: name, sceneId: where.scene } };
    }),
    action('listen_loop', async ({ loopId }, _host, where) => {
      if (loopId === undefined) {
        await listening.stop();
        return { success: true, message: 'Nothing is listened to.' };
      }
      const found = await find(where, loopId);
      if (!found) return refuse(...UNKNOWN);
      await listening.start(found.loop.id, await maker.sound(found.loop), found.batch.bars);
      return { success: true, message: 'The loop is playing.', changes: { loopId } };
    }),
    action('delete_loops', async ({ batchId }, _host, { project, scene }) => {
      if (!(await maker.batches(project, scene)).some(({ id }) => id === batchId)) return refuse('There is no such request for the active scene.', UNKNOWN[1]);
      await listening.stop();
      await maker.remove(project, String(batchId));
      return { success: true, message: 'The loops are deleted. Those in the scene stay.', changes: { batchId } };
    }),
    action('stop_making_loops', async () => {
      if (!maker.underWay) return refuse('No loops are being made.', 'Nothing has to be done.');
      maker.stop();
      return { success: true, message: 'Studio waits no longer. The request may still count for today.' };
    }),
  ]);
}
