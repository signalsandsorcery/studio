/**
 * The arrangement lanes' waveforms on Web, in the desktop's shape (`arrangement:getPeaks`).
 *
 * The desktop reads them from stems it has rendered to files. A browser keeps no such files: each layer is rendered here
 * the way Play renders it (dry, one pass of its loop), its peaks are kept, and the sound is let go. A layer whose
 * sound cannot be made shows no waveform, and the others still do.
 */
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { PeakCollector, type StemPeaksData } from '../../shared/audio/peak-levels';
import type { ArrangementPeaksReply, ArrangementPeaksRequest } from '../../shared/types/arrangement-editor.types';
import { songHasIts } from './browserTrackRender';
import { keptLayer, layerSource } from './browserLayerSound';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import type { BrowserProjectState, BrowserSceneRecord } from './browserProjectPersistence';

/** Only drawn, never heard: any rate will do, and the lanes stop at 64 frames a peak. */
const RATE = 48_000;

type Render = (track: BrowserPluginTrack, scene: BrowserSceneRecord, bpm: number, rate: number) => Promise<AudioBuffer | null>;

interface Kept {
  /** All that the sound is made from. */
  from: string;
  key: string;
  peaks: StemPeaksData;
}

/** The scenes the arrangement plays, and the tracks it brings in from other scenes. */
function played(doc: ArrangementDoc): (track: BrowserPluginTrack) => boolean {
  const variants = Object.values(doc.variants);
  const scenes = new Set<string>(variants.map((variant) => variant.sceneId));
  const guests = new Set<string>(variants.flatMap((variant) => Object.keys(variant.layers)));
  return (track) => scenes.has(track.sceneId) || guests.has(track.id);
}

export class LanePeaksCache {
  private readonly kept = new Map<string, Kept>();
  private count = 0;
  private last: Promise<unknown> = Promise.resolve();

  /** `rate`: the rate the song plays at. A sound that was drawn is then the one that Play needs, and is not made again. */
  constructor(
    private readonly render: Render = async (...layer) => (await keptLayer(...layer))?.loop ?? null,
    private readonly rate: () => number = () => RATE,
  ) {}

  clear(): void {
    this.kept.clear();
  }

  /** The peaks of every layer `project`'s arrangement can play. `current` turns false when the answer is no longer wanted. */
  answer(project: BrowserProjectState, bpm: number, req: ArrangementPeaksRequest, current: () => boolean): Promise<ArrangementPeaksReply> {
    // One at a time: a second question meets what the first has made.
    const next = this.last.then(() => this.collect(project, bpm, req, current));
    this.last = next.catch(() => undefined);
    return next;
  }

  private async collect(project: BrowserProjectState, bpm: number, req: ArrangementPeaksRequest, current: () => boolean): Promise<ArrangementPeaksReply> {
    const tracks: ArrangementPeaksReply['tracks'] = {};
    if (!project.arrangement) return { tracks };
    const plays = played(project.arrangement);
    const all = getBrowserPluginStateStore().listAllTracks();
    const there = new Set(all.map((track) => track.id));
    for (const id of this.kept.keys()) if (!there.has(id)) this.kept.delete(id);
    for (const track of all) {
      if (!current()) break;
      const scene = project.scenes[track.sceneId];
      if (!scene || !plays(track)) continue;
      if (req.trackIds && !req.trackIds.includes(track.id)) continue;
      const layer = await this.layer(track, scene, bpm);
      if (!layer) continue;
      const key = `${layer.key}|${req.fine ? 16 : 64}`;
      const { loopFrames, sampleRate, levels } = layer.peaks;
      tracks[track.id] = req.have?.[track.id] === key
        ? { key, same: true }
        : { key, loopFrames, sampleRate, levels: req.fine ? levels : levels.filter((level) => level.samplesPerPeak >= 64) };
    }
    return { tracks };
  }

  private async layer(track: BrowserPluginTrack, scene: BrowserSceneRecord, bpm: number): Promise<Kept | null> {
    const source = layerSource(track);
    if (source === null) return null;
    const from = JSON.stringify([source, scene.bars, scene.timeSignature, bpm]);
    const kept = this.kept.get(track.id);
    if (kept?.from === from) return kept;
    // Between two layers the page gets its turn: rendering one keeps it busy.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await songHasIts();
    // That can take seconds. What was changed meanwhile is drawn as it is now, and kept under what it is made from.
    if (JSON.stringify(layerSource(track)) !== JSON.stringify(source)) return this.layer(track, scene, bpm);
    try {
      const sampleRate = this.rate();
      const sound = await this.render(track, scene, bpm, sampleRate);
      if (!sound) return null;
      const peaks = new PeakCollector(sound.length);
      for (let c = 0; c < sound.numberOfChannels; c++) peaks.add(0, sound.getChannelData(c), sound.length);
      const made = { from, key: `web-${(this.count += 1)}`, peaks: { loopFrames: sound.length, sampleRate, levels: peaks.levels() } };
      this.kept.set(track.id, made);
      return made;
    } catch (error) {
      console.warn(`[arranger] no waveform for "${track.name}":`, error);
      this.kept.delete(track.id);
      return null;
    }
  }
}
