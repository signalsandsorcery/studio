import type { MusicalContext, PluginMidiNote, PostProcessOptions } from '../../../shared/types/plugin-sdk.types';
import { KeySchema, ModeSchema, type ClipSpec, type Note } from '../schemas/clip-spec.schema';
import { MidiProcessor, type ProcessingOptions } from './midi-processor';

/**
 * A panel's `postProcessMidi`, for Desktop and Web alike: quantize, swing, scale, register and overlaps. `context` is
 * asked for the scene's key only when a scale is to be enforced; null means it is not known, and C major is used.
 */
export async function postProcessNotes(
  notes: PluginMidiNote[],
  options: PostProcessOptions,
  context: () => Promise<Pick<MusicalContext, 'key' | 'mode' | 'bars'> | null>,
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
  let metaKey: ClipSpec['meta']['key'] = 'C';
  let metaMode: ClipSpec['meta']['mode'] = 'major';
  let metaBars = 4;
  if (options.enforceScale) {
    const ctx = await context();
    const parsedKey = KeySchema.safeParse(ctx?.key);
    if (parsedKey.success) metaKey = parsedKey.data;
    const parsedMode = ModeSchema.safeParse(ctx?.mode);
    if (parsedMode.success) metaMode = parsedMode.data;
    if (ctx && Number.isInteger(ctx.bars) && ctx.bars > 0) metaBars = ctx.bars;
  }

  // Build a services-compatible ClipSpec for the processor
  const spec: ClipSpec = {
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
