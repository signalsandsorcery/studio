/**
 * Animate on Web: which animations a scene has, and what each does to the tracks as they play.
 *
 * The rules, the numbers and the refusals are Desktop's (shared/audio/animations.ts, main/services/core-animate.ts). A scene
 * keeps only what the musician set. What follows from it (the hits a track ducks to, the length of the loop, a fade's
 * curve) is worked out each time the scene is loaded into the engine, so a changed note, length or tempo is followed.
 */
import { compileAnimation, findSlotConflict, ghostGrid, slotForType, toAnimations, validateAnimationSpec, type AnimateSceneShape } from '../../shared/audio/animations';
import { lanePlaces, toVolumeLane } from '../../shared/sasplay/volume-lane';
import { PluginError, type AnimateState, type AnimationSpec } from '../../shared/types/plugin-sdk.types';
import type { BusShape, KickTrack } from './browserBusShape';

type Part = Partial<Pick<KickTrack, 'notes' | 'loopQn'>>;
const SAME_HIT_QN = 1e-3;

/** Every hit of the tracks a reactive animation listens to, in one pass of the scene. A shorter part repeats, as it does when it plays. */
export function hitsOf(parts: Iterable<Part>, sceneQn: number): number[] {
  const hits: number[] = [];
  for (const { notes = [], loopQn = 0 } of parts) {
    const every = loopQn > 0 ? loopQn : sceneQn;
    if (!(every > 0)) continue;
    for (let from = 0; from < sceneQn - 1e-9; from += every) {
      for (const { startBeat } of notes) if (startBeat >= 0 && startBeat < every && from + startBeat < sceneQn) hits.push(from + startBeat);
    }
  }
  return hits.sort((a, b) => a - b).filter((hit, i, all) => i === 0 || hit - all[i - 1] > SAME_HIT_QN);
}

function onsetsOf(spec: AnimationSpec, parts: ReadonlyMap<string, Part>, sceneQn: number): number[] | undefined {
  const { listen } = spec;
  if (!listen) return undefined;
  if (listen.derive === 'ghost-four-floor') return ghostGrid(sceneQn, 1);
  if (listen.derive === 'ghost-eighths') return ghostGrid(sceneQn, 0.5);
  return hitsOf(listen.sources.flatMap((id) => parts.get(id) ?? []), sceneQn);
}

/** What the scene's animations do to each of its tracks: ducking, Motion and a volume curve. */
export function trackAnimations(specs: readonly AnimationSpec[], parts: ReadonlyMap<string, Part>, shape: AnimateSceneShape): Map<string, Partial<BusShape>> {
  const done = new Map<string, Partial<BusShape>>();
  for (const spec of specs) {
    const targets = spec.targets.filter((id) => parts.has(id));
    if (!spec.enabled || targets.length === 0) continue;
    for (const push of compileAnimation({ ...spec, targets }, shape, onsetsOf(spec, parts, shape.loopLengthQn)).pushes) {
      const held = done.get(push.trackDbId) ?? {};
      if (push.kind === 'volume-curve') held.lane = lanePlaces(push.points);
      else if (push.kind === 'track-duck') {
        const { amount, presetId, onsetsQn } = push.config;
        held.duck = { amount, presetId, onsets: onsetsQn, velocities: [], lengthQn: 0 };
      } else held.motion = push.config as BusShape['motion'];
      done.set(push.trackDbId, held);
    }
  }
  return done;
}

export interface AnimationEdit { animations: AnimationSpec[]; label: string; dragKey?: string }

export interface AnimateHost {
  /** A scene's animations, shape and tracks, or null when the project has no such scene. */
  scene(sceneId: string): { animations: unknown; shape: AnimateSceneShape; tracks: ReadonlyArray<Part & { id: string; name: string; volumeLane?: unknown }> } | null;
  /**
   * One edit of the scene's list: saved, heard at once and one Undo step. Quick changes with one `dragKey` are one step.
   * `change` runs when the edit's turn has come, so it reads what the edits before it left. Null changes nothing.
   */
  save(sceneId: string, change: () => AnimationEdit | null, step: unknown): Promise<{ success: boolean; error?: string }>;
}

const METHODS = new Set(['getAnimateState', 'setAnimation', 'removeAnimation', 'refreshAnimations']);
const refuse = (message: string, details?: Record<string, unknown>): never => { throw new PluginError('VALIDATION_ERROR', message, details); };

export class BrowserAnimate {
  constructor(private readonly host: AnimateHost) {}

  handles(method: string): boolean { return METHODS.has(method); }

  async invoke(method: string, args: readonly unknown[], activeSceneId: string | null, step?: unknown): Promise<AnimateState | undefined> {
    const sceneId = typeof args[0] === 'string' ? args[0] : '';
    if (method === 'getAnimateState') return this.state(sceneId);
    // Everything that follows from the notes is worked out as the scene is loaded: there is nothing to send again.
    if (method === 'refreshAnimations') return undefined;
    if (!sceneId) throw new PluginError('NO_ACTIVE_SCENE', 'Animate needs a scene id');
    if (activeSceneId && sceneId !== activeSceneId) refuse(`Animate edits target the active scene (${activeSceneId}), got ${sceneId}`);
    if (method === 'removeAnimation') return this.keep(sceneId, () => this.without(sceneId, args[1]), step);
    // A copy: the panel may go on changing its own object.
    const spec = JSON.parse(JSON.stringify(args[1] ?? {})) as AnimationSpec;
    validateAnimationSpec(spec);
    return this.keep(sceneId, () => this.having(sceneId, spec), step);
  }

  private read(sceneId: string): NonNullable<ReturnType<AnimateHost['scene']>> {
    return this.host.scene(sceneId) ?? refuse(`Scene "${sceneId}" is not in the open project`, { reason: 'SCENE_NOT_IN_PROJECT', sceneId });
  }

  private having(sceneId: string, spec: AnimationSpec): AnimationEdit {
    const scene = this.read(sceneId);
    const tracks = new Map(scene.tracks.map((track) => [track.id, track]));
    const absent = (ids: readonly string[]): string => ids.filter((id) => !tracks.has(id)).join(', ');
    const noTargets = absent(spec.targets);
    if (noTargets) refuse(`Animation targets not found in this scene: ${noTargets}`);
    const noSources = absent(spec.listen?.sources ?? []);
    if (noSources) refuse(`Listen sources not found in this scene: ${noSources}`);
    const held = toAnimations(scene.animations);
    const conflict = findSlotConflict(spec, held);
    if (conflict) {
      const claiming = held.find(({ id }) => id === conflict.animationId);
      refuse(`'${spec.type}' conflicts with the enabled '${claiming?.type}' animation on "${tracks.get(conflict.trackDbId)?.name}" — `
        + `both need the track's ${conflict.slot} slot. Disable one or retarget.`);
    }
    // A curve the musician drew is never replaced by a fade.
    const drawn = spec.enabled && slotForType(spec.type) === 'volume-curve'
      ? spec.targets.find((id) => toVolumeLane(tracks.get(id)?.volumeLane).length > 0) : undefined;
    if (drawn) {
      refuse(`"${tracks.get(drawn)?.name}" has volume automation Animate did not write; Animate leaves it as it is. `
        + 'Clear the track\'s volume automation to let Animate manage it.', { reason: 'LANE_OWNED_BY_USER', trackId: drawn });
    }
    const at = held.findIndex(({ id }) => id === spec.id);
    return at < 0 ? { animations: [...held, spec], label: 'Add animation' }
      : { animations: held.map((one, i) => (i === at ? spec : one)), label: 'Change animation', dragKey: spec.id };
  }

  private without(sceneId: string, id: unknown): AnimationEdit | null {
    const held = toAnimations(this.read(sceneId).animations);
    const animations = held.filter((one) => one.id !== id);
    return animations.length === held.length ? null : { animations, label: 'Remove animation' };
  }

  private async keep(sceneId: string, change: () => AnimationEdit | null, step: unknown): Promise<AnimateState> {
    let refusal: unknown;
    const saved = await this.host.save(sceneId, () => {
      try { return change(); } catch (error: unknown) {
        refusal = error;
        return null;
      }
    }, step);
    if (refusal) throw refusal;
    if (!saved.success) throw new PluginError('ENGINE_ERROR', saved.error ?? 'The project could not be saved');
    return this.state(sceneId);
  }

  private state(sceneId: string): AnimateState {
    const scene = this.host.scene(sceneId);
    if (!scene) return { animations: [] };
    const tracks = new Map(scene.tracks.map((track) => [track.id, track]));
    const ref = (dbId: string): AnimateState['animations'][number]['targets'][number] => ({ dbId, name: tracks.get(dbId)?.name ?? dbId, missing: !tracks.has(dbId) });
    return {
      animations: toAnimations(scene.animations).map((spec) => {
        const { onsetCount } = spec.enabled && spec.targets.some((id) => tracks.has(id))
          ? compileAnimation(spec, scene.shape, onsetsOf(spec, tracks, scene.shape.loopLengthQn)) : { onsetCount: undefined };
        return { spec, targets: spec.targets.map(ref), sources: (spec.listen?.sources ?? []).map(ref), ...(onsetCount === undefined ? {} : { onsetCount }) };
      }),
    };
  }
}

/** The same animations on a copy of the scene, whose tracks have new ids. A track that was not copied is left out. */
export function animationsOnCopy(raw: unknown, copyOf: ReadonlyMap<string, string>, newId: () => string): AnimationSpec[] {
  const moved = (ids: readonly string[]): string[] => ids.flatMap((id) => copyOf.get(id) ?? []);
  return toAnimations(toAnimations(raw).map((spec) => ({
    ...spec, id: newId(), targets: moved(spec.targets), ...(spec.listen ? { listen: { ...spec.listen, sources: moved(spec.listen.sources) } } : {}),
  })));
}
