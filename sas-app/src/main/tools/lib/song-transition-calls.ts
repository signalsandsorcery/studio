/**
 * The Transitions tab by command: list the ways between the scenes, make, choose and delete transitions. The same names, inputs
 * and answers on Desktop (tools/song-transition-tools.ts) and for an agent on Web (renderer/services/browserElectronApiShim.ts).
 */
import type { SceneTransitions, TransitionPair, TransitionPairList, TransitionsMade, TransitionWish } from '../../../shared/types/song-transitions.types';
import type { ArrangementIpcReply } from '../../../shared/types/arrangement-editor.types';
import type { OperationResult, ToolInputSchema } from '../../../shared/types/tool-registry.types';
import { changedWishes } from '../../../shared/sasplay/changed-transitions';
import { TRANSITION_TYPES, type TransitionType } from '../../../shared/sasplay/song-bridge';
import { resolveScene } from '../../services/entity-resolver';

const PAIR = {
  pair: { type: 'string', description: 'The way, by its id from list_transition_pairs. Or pass from and to.' },
  from: { type: 'string', description: 'Name or id of the scene the transition leaves. Silence: an intro' },
  to: { type: 'string', description: 'Name or id of the scene it leads into. Silence: an outro' },
} as const;

export interface TransitionToolSpec { name: string; description: string; inputSchema: ToolInputSchema; readOnly?: true; examples: string[] }

export const TRANSITION_TOOLS: readonly TransitionToolSpec[] = [
  {
    name: 'list_transition_pairs',
    readOnly: true,
    examples: ['sas run list_transition_pairs'],
    description: `Every way from one scene of the arrangement to another (n scenes have n × (n − 1)), with the kinds of transition that suit the two scenes, what was made for it and which of them are chosen. Chosen transitions go into the song file (arrangement_export outputs=["sasplay"]) and into the published song: wherever the song goes that way, and when a listener jumps. With several chosen for one way the player takes another one each time. The Arranger does not play them.
WHEN TO USE: before generate_transition_options and select_transition; "which transitions are missing?".
OUTPUTS: { changes: { pairs: [{ id, from, to, inSong (how often the song goes this way), blocked?, bars (possible lengths), proposals: [{ type, bars, why }] (best first), made: [{ id, type, bars, note?, changed? }], chosen: [id] }], ends (the intro, from Silence, and the outro, to Silence, of each scene, in the same form), missing (of pairs), notInSong, left (today, once known), signedIn } }.`,
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'generate_transition_options',
    examples: [
      'sas run generate_transition_options -p from=Verse -p to=Drop',
      'sas run generate_transition_options -p from=Verse -p to=Drop -p type=breakdown -p bars=4',
      'sas run generate_transition_options -p missing=true -p count=6',
      'sas run generate_transition_options -p changed=true -p count=2',
    ],
    description: `Have the account's service make a transition for one way between two scenes, for every way that has none (missing=true), or again for every chosen one whose scenes have changed since (changed=true: in its own kind and length, chosen in its place; the older one stays in the list). It is made from the end of the first scene and the start of the second, which are sent without the singing: the tracks of the two voice panels and those with the role vocals. Each one that is made uses up one of the account's transitions for the day, also when it is not taken, and is chosen at once, beside those that were chosen before. Without a type the first proposal of list_transition_pairs is made.
COST: with missing=true or changed=true pass count, the number that will be made. Without it, or with another number, nothing is made and the answer says how many it would be.
INPUTS: pair, or from and to; or missing=true or changed=true with count. type (${TRANSITION_TYPES.join(' | ')}), bars (1, 2 or 4).
OUTPUTS: { changes: { made: [{ pair, option }], pairs, missing, left } }. When one fails, those before it stay.`,
    inputSchema: {
      type: 'object',
      properties: {
        ...PAIR,
        missing: { type: 'boolean', description: 'Every way that has no transition yet' },
        changed: { type: 'boolean', description: 'Every chosen transition whose scenes have changed since it was made. Takes no type and no bars' },
        count: { type: 'integer', description: 'With missing or changed: how many you agree to have made' },
        type: { type: 'string', enum: [...TRANSITION_TYPES], description: 'The kind. Leave it out for what suits the two scenes.' },
        bars: { type: 'integer', enum: [1, 2, 4], description: 'How long. A breakdown has at least 2.' },
      },
      required: [],
    },
  },
  {
    name: 'select_transition',
    examples: ['sas run select_transition -p from=Verse -p to=Drop -p option=<id>', 'sas run select_transition -p from=Verse -p to=Drop -p option=<id>,<id>', 'sas run select_transition -p from=Verse -p to=Drop -p option=none'],
    description: `Choose which transitions go into the song file for one way between two scenes, or none: then the scenes follow each other as arranged. Several: the player takes another one each time. What is not named is not chosen any more, and stays in the list.
INPUTS: pair, or from and to; option (an id from list_transition_pairs, several with commas between them, or "none").
OUTPUTS: { changes: { pair, chosen: [id], pairs, missing, left } }.`,
    inputSchema: { type: 'object', properties: { ...PAIR, option: { type: 'string', description: 'Id of a made transition, several ids with commas between them, or "none"' } }, required: ['option'] },
  },
  {
    name: 'remove_transition_option',
    examples: ['sas run remove_transition_option -p option=<id>'],
    description: `Delete a transition that was made. There is no Undo: to leave it out of the song and keep it, use select_transition option=none.
INPUTS: option (an id from list_transition_pairs).
OUTPUTS: { changes: { removed, pairs, missing, left } }.`,
    inputSchema: { type: 'object', properties: { option: { type: 'string', description: 'Id of a made transition' } }, required: ['option'] },
  },
];

const isMissing = ({ blocked, made }: TransitionPair): boolean => !blocked && made.length === 0;
const factsOf = ({ pairs, ends, notInSong, left, signedIn }: TransitionPairList): Record<string, unknown> => ({ pairs, ends, missing: pairs.filter(isMissing).length, notInSong, left, signedIn });
const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
const refused = (action: string, error: string, message: string, changes?: Record<string, unknown>): OperationResult => ({ success: false, action, error, message, ...(changes ? { changes } : {}) });

/** The way that the words name, or an answer that says why none. */
function pairNamed(action: string, { pairs: between, ends = [] }: TransitionPairList, params: Record<string, unknown>): TransitionPair | OperationResult {
  const pairs = [...between, ...ends];
  const id = text(params.pair);
  if (id) return pairs.find((pair) => pair.id === id) ?? refused(action, 'pair_not_found', `The song has no way ${id}. See list_transition_pairs.`);
  const scenes = [...new Map(pairs.map((pair) => [pair.id.split('>')[0], pair.from]))].map(([scene, name]) => ({ id: scene, name }));
  const ids: string[] = [];
  for (const end of ['from', 'to'] as const) {
    const words = text(params[end]);
    if (!words) return refused(action, 'validation_failed', 'Pass pair, or from and to: the names of the two scenes.');
    const found = resolveScene({ selector: words }, scenes);
    if (found.status === 'ambiguous') return refused(action, 'clarification_needed', `"${words}" could be: ${(found.candidates ?? []).map(({ candidate }) => `${candidate.name} (${candidate.id})`).join(', ')}. Pass the id.`);
    if (!found.match) return refused(action, 'scene_not_found', `No scene of the arrangement is called "${words}".`);
    ids.push(found.match.id);
  }
  return pairs.find((pair) => pair.id === ids.join('>')) ?? refused(action, 'pair_not_found', 'A transition leads from one scene to another one, or from or to Silence.');
}
const isAnswer = (value: TransitionPair | OperationResult): value is OperationResult => 'success' in value;

/** What a call of generate_transition_options would make: nothing is made here. */
export async function transitionWishes(transitions: SceneTransitions, params: Record<string, unknown>): Promise<{ wishes: TransitionWish[] } | OperationResult> {
  const action = 'generate_transition_options';
  const list = await transitions.list();
  if (!list.ok) return refused(action, list.errorCode ?? 'transitions_unreadable', list.error);
  const type = text(params.type) || undefined;
  if (type !== undefined && !TRANSITION_TYPES.some((one) => one === type)) return refused(action, 'validation_failed', `type must be one of: ${TRANSITION_TYPES.join(', ')}.`);
  const bars = params.bars === undefined || params.bars === null ? undefined : Number(params.bars);
  if (bars !== undefined && !Number.isInteger(bars)) return refused(action, 'validation_failed', 'bars must be 1, 2 or 4.');
  const wish = { ...(type ? { type: type as TransitionType } : {}), ...(bars ? { bars } : {}) };
  if (!list.data.signedIn) return refused(action, 'SIGNED_OUT', 'Sign in to make a transition.');
  if (params.missing === true && params.changed === true) return refused(action, 'validation_failed', 'Pass missing=true or changed=true, not both.');
  if (params.missing !== true && params.changed !== true) {
    const pair = pairNamed(action, list.data, params);
    return isAnswer(pair) ? pair : { wishes: [{ pair: pair.id, ...wish }] };
  }
  const again = params.changed === true;
  if (again && (type || bars)) return refused(action, 'validation_failed', 'With changed=true each one keeps its own kind and length: leave out type and bars.');
  const wishes: TransitionWish[] = again ? changedWishes(list.data.pairs) : list.data.pairs.filter(isMissing).map(({ id }) => ({ pair: id, ...wish }));
  const all = wishes.length;
  if (!all) return { success: true, action, message: `${again ? 'No chosen transition has scenes that changed since it was made.' : 'No way between two scenes is without a transition.'} Nothing was made.`, changes: { made: [], ...factsOf(list.data) } };
  if (params.count !== all) {
    const ways = list.data.pairs.filter(({ id }) => wishes.some(({ pair }) => pair === id)).map(({ from, to }) => `${from} to ${to}`).join(', ');
    return refused(action, 'count_needed', `${all} would be made${again ? ' again' : ''}: ${ways}. They use ${all} of the account's transitions for the day${list.data.left === null ? '' : `, which has ${list.data.left} left`}. Pass count=${all} to have them made. Nothing was made.`, { wouldMake: all, left: list.data.left });
  }
  return { wishes };
}

export function madeAnswer(reply: ArrangementIpcReply<TransitionsMade>): OperationResult {
  const action = 'generate_transition_options';
  if (!reply.ok) return refused(action, reply.errorCode ?? 'transition_failed', reply.error);
  const { made, list } = reply.data;
  const notes = list.pairs.flatMap(({ from, to, made: all }) => all.filter(({ id, note }) => note && made.some(({ option }) => option === id)).map(({ note }) => `${from} to ${to}: ${note}`));
  return { success: true, action, message: `${made.length === 1 ? 'One transition was' : `${made.length} transitions were`} made and chosen.${notes.length ? ` ${notes.join(' ')}` : ''}`, changes: { made, ...factsOf(list) } };
}

/** Runs a call to its end. Desktop runs generate_transition_options as a job instead. */
export async function runTransitionCall(transitions: SceneTransitions, action: string, params: Record<string, unknown>): Promise<OperationResult> {
  if (action === 'generate_transition_options') {
    const wanted = await transitionWishes(transitions, params);
    return 'wishes' in wanted ? madeAnswer(await transitions.make(wanted.wishes)) : wanted;
  }
  const answered = (reply: ArrangementIpcReply<TransitionPairList>, message: (list: TransitionPairList) => string, changes: Record<string, unknown> = {}): OperationResult =>
    (reply.ok ? { success: true, action, message: message(reply.data), changes: { ...changes, ...factsOf(reply.data) } } : refused(action, reply.errorCode ?? 'transitions_unreadable', reply.error));
  // An agent may send a list instead.
  const options = [...new Set([params.option].flat().flatMap((one) => text(one).split(',')).map((one) => one.trim()).filter(Boolean))];
  if (action === 'list_transition_pairs') {
    return answered(await transitions.list(), ({ pairs }) => `${pairs.length} ways between the scenes: ${pairs.filter(({ chosen }) => chosen.length).length} have a transition, ${pairs.filter(isMissing).length} have none yet.`);
  }
  if (!options.length) return refused(action, 'validation_failed', action === 'select_transition' ? 'Pass option: the id of a made transition, several with commas between them, or "none".' : 'Pass option: the id of a made transition.');
  if (action === 'remove_transition_option') {
    if (options.length > 1) return refused(action, 'validation_failed', 'Pass one id: each transition is deleted by itself.');
    return answered(await transitions.remove(options[0]), () => 'The transition is deleted.', { removed: options[0] });
  }
  const list = await transitions.list();
  if (!list.ok) return refused(action, list.errorCode ?? 'transitions_unreadable', list.error);
  const pair = pairNamed(action, list.data, params);
  if (isAnswer(pair)) return pair;
  if (options.length > 1 && options.includes('none')) return refused(action, 'validation_failed', 'Pass ids or "none", not both.');
  const chosen = options[0] === 'none' ? [] : options;
  return answered(await transitions.choose(pair.id, chosen), () => (chosen.length > 1 ? `These ${chosen.length} transitions go into the song from ${pair.from} to ${pair.to}: the player takes another one each time.` : chosen.length ? `This transition goes into the song from ${pair.from} to ${pair.to}.` : `No transition from ${pair.from} to ${pair.to}.`), { pair: pair.id, chosen });
}
