import {
  PluginError,
  type MidiClipData,
  type MidiWriteResult,
  type ReadMidiResult,
  type ExportMidiBundleOptions,
  type ExportMidiBundleResult,
  type PluginMidiNote,
  type PostProcessOptions,
} from '../../../shared/types/plugin-sdk.types';
import {
  encodeTrackToSMF,
  assignUniqueFilenames,
} from '../../utils/midi-file-writer';
import { MidiProcessor } from '../../../services/midi/post-processing/midi-processor';
import type { ProcessingOptions } from '../../../services/midi/post-processing/midi-processor';
import type { ClipSpec as ServicesClipSpec, Note } from '../../../services/midi/schemas/clip-spec.schema';
import { KeySchema, ModeSchema } from '../../../services/midi/schemas/clip-spec.schema';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * MIDI methods for PluginHostImpl, extracted as a mixin from plugin-host-impl.ts
 * (god-file split W8): writeMidiClip, clearMidi, exportTracksAsMidiBundle,
 * postProcessMidi. Reaches shared state + helpers (getEngine, assertOwned) via
 * the protected members on PluginHostImplCore.
 */
export function MidiMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  async writeMidiClip(trackId: string, clip: MidiClipData): Promise<MidiWriteResult> {
    this.assertOwned(trackId);
    // Meter gate (SDK 2.50.0): writing MIDI is a content mutation — refuse in
    // scenes whose meter the plugin doesn't support (active-scene fallback).
    await this.assertSceneMeterSupported();

    if (!clip.notes || clip.notes.length === 0) {
      throw new PluginError('INVALID_MIDI', 'Cannot write empty MIDI clip');
    }

    const engine = await this.getEngine();

    // Delegates to the extracted midi-clip-write-service (Phase 2) so the
    // piano-roll panels and the agent `midi_write_notes` tool replace MIDI
    // through ONE implementation (clear → create → DB persist incl. the P1a
    // sasTrackId self-heal → debounced save) — same pattern as
    // track-sound-read.ts. The mixin keeps ONLY the host bookkeeping
    // (ownership assert, empty-clip guard, engineIdToDbId cache).
    const { writeMidiClipToTrack } = await import('../midi-clip-write-service');
    const outcome = await writeMidiClipToTrack({
      engine,
      trackId,
      startTime: clip.startTime,
      endTime: clip.endTime,
      tempo: clip.tempo,
      notes: clip.notes.map((note: PluginMidiNote) => ({
        pitch: note.pitch,
        startBeat: note.startBeat,
        durationBeats: note.durationBeats,
        velocity: note.velocity,
        channel: note.channel,
      })),
      projectId: this.projectId,
      knownDbId: this.engineIdToDbId.get(trackId),
      onDbIdResolved: (dbId: string): void => {
        this.engineIdToDbId.set(trackId, dbId);
      },
      logContext: `PluginHost:${this.pluginId}`,
    });

    // Panel-path emission: agent MIDI tools emit `track:midi-written` through
    // ToolRegistry, but panel writes land here directly — without this,
    // main-process subscribers (document dirty, sidechain refresh) never see
    // drum/bass panel generation. Precedent: track-freeze-service's direct
    // DomainEventBus emits.
    try {
      const { DomainEventBus } = await import('../domain-event-bus');
      const { makeDomainEvent } = await import('../../../shared/types/domain-events');
      DomainEventBus.getInstance().emit(
        makeDomainEvent('track:midi-written', {
          trackId,
          noteCount: outcome.notesInserted,
        })
      );
    } catch (error) {
      console.warn(`[PluginHost:${this.pluginId}] track:midi-written emit failed:`, error);
    }

    return {
      notesInserted: outcome.notesInserted,
      bars: outcome.bars,
    };
  }

  async clearMidi(trackId: string): Promise<void> {
    this.assertOwned(trackId);
    // Freeze gate (§8.1 revision): clearing MIDI is a sound edit — lift the
    // freeze first (or refuse with the remedy when its plugins are missing).
    const { autoUnfreezeForSoundEdit } = await import('../track-freeze-service');
    await autoUnfreezeForSoundEdit(trackId, 'clear MIDI');
    const engine = await this.getEngine();
    const result = await engine.clearMidiClips(trackId);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to clear MIDI: ${result.error}`);
    }
  }

  /**
   * Read a track's current MIDI clips from the engine (LIVE state) for the
   * piano-roll editor. Ownership-gated like writeMidiClip. Reads the engine,
   * NOT the DB — so it reflects unsaved generator output and needs no
   * project_id scoping (do NOT "fix" this into a DB query). Returns
   * `{ clips: [] }` when the track has no MIDI or the engine read fails, so
   * the caller never has to try/catch. Mirrors the note mapping used by
   * exportTracksAsMidiBundle.
   */
  async readMidiNotes(trackId: string): Promise<ReadMidiResult> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.getTrackMidiNotes(trackId);
    if (!result.ok || !result.data) {
      return { clips: [] };
    }
    return {
      clips: result.data.clips.map((c) => ({
        startTime: c.startTime,
        endTime: c.endTime,
        notes: c.notes.map((n) => ({
          pitch: n.pitch,
          startBeat: n.startBeat,
          durationBeats: n.durationBeats,
          velocity: n.velocity,
          channel: n.channel ?? 0,
        })),
      })),
    };
  }

  /**
   * Cross-panel READ for "re-sound a part on a different instrument": read a
   * source track's persisted MIDI by DB row id, NOT ownership-gated (the source
   * is owned by a different panel in the same scene). Project-scoped. Reads the
   * DB `midi_data` (the same source the faithful `import_track_from_scene` uses)
   * and maps it to the beat-based `readMidiNotes` shape; the loop span comes
   * from the source scene's length + project tempo. Returns `{ clips: [] }`
   * when there's no MIDI so the caller never has to try/catch. The sibling
   * sound-only read is `getTrackSound`. @since SDK 2.20.0
   */
  async readImportableTrackMidi(_sourceTrackDbId: string): Promise<ReadMidiResult> {
    const projectId = this.projectId;
    if (!projectId) return { clips: [] };
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('midi: the music DB rows');
  }

  async exportTracksAsMidiBundle(
    options?: ExportMidiBundleOptions
  ): Promise<ExportMidiBundleResult> {
    try {
      // 1. Get all tracks owned by this plugin in the active scene
      const tracks = await this.getPluginTracks();
      if (tracks.length === 0) {
        return { success: false, error: 'No tracks to export in the active scene' };
      }

      // 2. Read MIDI clips for each track from the engine
      const engine = await this.getEngine();
      interface TrackMidiBundle {
        trackName: string;
        clips: Array<{
          startTime: number;
          endTime: number;
          notes: Array<{
            pitch: number;
            startBeat: number;
            durationBeats: number;
            velocity: number;
            channel: number;
          }>;
        }>;
      }

      const tracksWithMidi: TrackMidiBundle[] = [];
      let skippedCount = 0;
      for (const track of tracks) {
        const midiResult = await engine.getTrackMidiNotes(track.id);
        if (!midiResult.ok || !midiResult.data || midiResult.data.clips.length === 0) {
          skippedCount++;
          continue;
        }

        // Filter out clips with no notes
        const nonEmptyClips = midiResult.data.clips
          .filter(c => c.notes.length > 0)
          .map(c => ({
            startTime: c.startTime,
            endTime: c.endTime,
            notes: c.notes.map(n => ({
              pitch: n.pitch,
              startBeat: n.startBeat,
              durationBeats: n.durationBeats,
              velocity: n.velocity,
              channel: n.channel ?? 0,
            })),
          }));

        if (nonEmptyClips.length === 0) {
          skippedCount++;
          continue;
        }

        tracksWithMidi.push({
          trackName: track.name,
          clips: nonEmptyClips,
        });
      }

      if (tracksWithMidi.length === 0) {
        return { success: false, error: 'No tracks contain MIDI data to export' };
      }

      // 3. Get current BPM from engine (matches what user is hearing)
      const bpmResult = await engine.transportGetBPM();
      const bpm = bpmResult.ok && typeof bpmResult.data === 'number' ? bpmResult.data : 120;

      // 4. Show save dialog for the ZIP destination
      const { dialog, BrowserWindow } = require('electron') as typeof import('electron');
      const mainWindow = BrowserWindow.getAllWindows()[0];
      const defaultBase = (options?.defaultName ?? 'midi-tracks').replace(/[<>:"/\\|?*]/g, '_');
      const dialogOptions: Electron.SaveDialogOptions = {
        title: 'Export MIDI Tracks',
        defaultPath: `${defaultBase}.zip`,
        filters: [{ name: 'ZIP Archive', extensions: ['zip'] }],
      };
      const saveResult = mainWindow
        ? await dialog.showSaveDialog(mainWindow, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions);

      if (saveResult.canceled || !saveResult.filePath) {
        return { success: false, canceled: true };
      }

      // 5. Assign collision-free filenames and encode each track
      const filenames = assignUniqueFilenames(tracksWithMidi.map(t => t.trackName));

      // 6. Build the ZIP archive
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const archiver = require('archiver') as typeof import('archiver');
      const fsSync = require('fs') as typeof import('fs');

      await new Promise<void>((resolve, reject) => {
        const output = fsSync.createWriteStream(saveResult.filePath as string);
        const archive = archiver('zip', { zlib: { level: 6 } });

        output.on('close', () => resolve());
        archive.on('error', (err: Error) => reject(err));
        archive.pipe(output);

        for (let i = 0; i < tracksWithMidi.length; i++) {
          const track = tracksWithMidi[i];
          const filename = filenames[i];
          const smfBytes = encodeTrackToSMF({
            trackName: track.trackName,
            clips: track.clips,
            bpm,
          });
          archive.append(Buffer.from(smfBytes), { name: filename });
        }

        archive.finalize();
      });

      console.log(
        `[PluginHost:${this.pluginId}] Exported ${tracksWithMidi.length} MIDI tracks (skipped ${skippedCount}) to ${saveResult.filePath}`
      );

      return {
        success: true,
        filePath: saveResult.filePath,
        trackCount: tracksWithMidi.length,
        skippedCount,
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[PluginHost:${this.pluginId}] exportTracksAsMidiBundle failed:`, error);
      return { success: false, error: msg };
    }
  }

  async postProcessMidi(
    notes: PluginMidiNote[],
    options: PostProcessOptions
  ): Promise<PluginMidiNote[]> {
    // Convert from plugin note format to internal ClipSpec format
    const internalNotes: Note[] = notes.map((n: PluginMidiNote): Note => ({
      start_qn: n.startBeat,
      dur_qn: n.durationBeats,
      pitch: n.pitch,
      vel: n.velocity,
      chan: n.channel ?? 0,
      // 303 slide flag rides through so removeOverlaps can honor it.
      ...(n.slide === true ? { slide: true } : {}),
    }));

    // Scale enforcement needs the SCENE's key — this historically hardcoded
    // C major, silently snapping every non-C scene's notes to the wrong
    // scale. Fetch the musical context only when a scale-aware option is
    // requested so plain quantize/overlap calls stay engine-RPC-free.
    let metaKey: ServicesClipSpec['meta']['key'] = 'C';
    let metaMode: ServicesClipSpec['meta']['mode'] = 'major';
    let metaBars = 4;
    if (options.enforceScale) {
      try {
        const ctx = await this.getMusicalContext();
        const parsedKey = KeySchema.safeParse(ctx.key);
        if (parsedKey.success) metaKey = parsedKey.data;
        const parsedMode = ModeSchema.safeParse(ctx.mode);
        if (parsedMode.success) metaMode = parsedMode.data;
        if (Number.isInteger(ctx.bars) && ctx.bars > 0) metaBars = ctx.bars;
      } catch (error: unknown) {
        console.warn(
          `[PluginHost:${this.pluginId}] postProcessMidi: musical context unavailable, defaulting to C major:`,
          error
        );
      }
    }

    // Build a services-compatible ClipSpec for the processor
    const spec: ServicesClipSpec = {
      meta: {
        role: 'lead' as const,
        key: metaKey,
        mode: metaMode,
        bars: metaBars,
        time_signature: 'from_project' as const,
        swing: options.swing ?? 0,
      },
      constraints: {
        density: 3,
        allow_nondiatonic: false,
        quantize_grid: '1/16' as const,
        humanize: options.humanize ?? 10,
      },
      notes: internalNotes,
    };

    // Map PostProcessOptions to internal ProcessingOptions
    const processingOptions: ProcessingOptions = {
      quantize: options.quantize,
      quantizeGrid: options.quantizeGrid,
      quantizeStrength: options.quantizeStrength,
      swing: options.swing,
      humanize: options.humanize,
      enforceScale: options.enforceScale,
      clampRegister: options.clampRegister !== undefined,
      removeOverlaps: options.removeOverlaps,
    };

    const processed = MidiProcessor.processClipSpec(spec, processingOptions);

    // If register clamping was requested, apply it separately with actual values
    let finalSpec = processed;
    if (options.clampRegister) {
      finalSpec = MidiProcessor.clampToRegister(
        processed,
        options.clampRegister[0],
        options.clampRegister[1]
      );
    }

    // Convert back to plugin note format
    return finalSpec.notes.map((n: Note): PluginMidiNote => ({
      pitch: n.pitch,
      startBeat: n.start_qn,
      durationBeats: n.dur_qn,
      velocity: n.vel,
      channel: n.chan ?? 0,
      ...(n.slide === true ? { slide: true } : {}),
    }));
  }
  };
}
