/**
 * What a panel is told about its tracks while a project is open: Mute, Solo, volume, pan, whose turn it is among
 * alternatives, and why a track is silent when its plugin stopped. The project document is the source, so an edit reaches the row whoever made it: the musician, an agent
 * or Undo. A push is always the whole state, because a panel replaces a row's state with it.
 *
 * Turns are the engine's: read when a loop begins and after each change of the document, only when the scene has a
 * group of this panel's tracks.
 */
import type { PluginTrackRuntimeState, TrackSoundNotice } from '../../shared/types/plugin-sdk.types';
import { dbToSlider } from '../../shared/utils/volume-conversion';
import { coreAltMembership, coreSceneById } from './core-alt-groups';
import { coreWaiting, type CoreAltRead } from './core-alt-rotation';
import type { CoreProjectModel, CoreTrack } from './core-document';
import { coreTrackOwner } from './core-host-methods';

const stateOf = (track: CoreTrack, waiting: boolean | undefined, soundNotice: TrackSoundNotice | null): PluginTrackRuntimeState => ({
  id: track.id,
  muted: track.muted,
  solo: track.soloed,
  volume: dbToSlider(track.levelDb),
  pan: track.pan,
  ...(waiting === undefined ? {} : { waiting }),
  ...(soundNotice ? { soundNotice } : {}),
});

export interface CoreTrackStateFeedDeps {
  pluginId: string;
  project(): CoreProjectModel | null;
  sceneId(): string | null;
  readAltGroups(sceneId: string): Promise<CoreAltRead>;
  /** What a track says about its own sound (core-plugin-host.ts `trackSoundNotice`). */
  soundNotice(track: CoreTrack): TrackSoundNotice | null;
  push(trackId: string, state: PluginTrackRuntimeState): void;
}

export class CoreTrackStateFeed {
  private told = new Map<string, string>();
  private turns = new Map<string, boolean>();
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private readonly deps: CoreTrackStateFeedDeps) {}

  /** Tell the panel what changed since it was last told. One pass at a time; a call during a pass asks for one more. */
  refresh(): Promise<void> {
    this.again = true;
    this.running ??= this.run().finally(() => { this.running = null; });
    return this.running;
  }

  stop(): void {
    this.stopped = true;
  }

  private tracks(): CoreTrack[] {
    const project = this.deps.project();
    const sceneId = this.deps.sceneId();
    const scene = project && sceneId ? coreSceneById(project, sceneId) : null;
    return (scene?.tracks ?? []).filter((track) => coreTrackOwner(track) === this.deps.pluginId);
  }

  private async run(): Promise<void> {
    while (this.again && !this.stopped) {
      this.again = false;
      const sceneId = this.deps.sceneId();
      if (sceneId && this.tracks().some((track) => coreAltMembership(track))) {
        const read = await this.deps.readAltGroups(sceneId);
        if (this.stopped) return;
        // An engine that cannot answer leaves the turns as they were last known.
        if (read.ok) this.turns = coreWaiting(read);
      }
      // Read again: the document may have moved while the engine answered.
      const told = new Map<string, string>();
      for (const track of this.tracks()) {
        const state = stateOf(track, coreAltMembership(track) ? this.turns.get(track.id) : undefined, this.deps.soundNotice(track));
        const text = JSON.stringify(state);
        told.set(track.id, text);
        if (this.told.get(track.id) !== text) this.deps.push(track.id, state);
      }
      this.told = told;
    }
  }
}
