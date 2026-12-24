import { barsToQn, barsToSeconds } from '../../shared/utils/time-signature';
import { normalizeMidiNotes, type TrackControlState } from './browserAudioEngine';
import { clipLength } from './browserLoopWindow';
import { clipLoopBeats, grimoireModule, usesGrimoire } from './browserGrimoireControl';
import { offlineVoice } from './browserGrimoireSampler';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import { playWebSynthNote } from './browserPolySynth';
import type { BrowserSceneRecord } from './browserProjectPersistence';
import { renderOffline } from './browserLoadWatch';

export function stemInputs(track: BrowserPluginTrack): TrackControlState {
  const clip = getBrowserPluginStateStore().get(track.pluginId, `track:${track.id}:midi`, track.sceneId);
  const midiNotes = normalizeMidiNotes(clip);
  const loopBeats = clipLoopBeats(clip, midiNotes);
  // Freeze is pre-fader so volume, pan, solo and mute remain editable.
  return {
    pluginId: track.pluginId, role: track.role || undefined,
    presetId: typeof track.meta?.presetId === 'string' ? track.meta.presetId : undefined,
    midiNotes, loopBeats, volume: 1, pan: 0, muted: false, solo: false,
  };
}

// Drive the same Rust clip transport, sampler, and Cantrips synth as the
// worklet, in an independent instance. No realtime audio device or JS clock.
export async function renderTrackStem(
  track: BrowserPluginTrack, scene: BrowserSceneRecord, bpm: number, rate: number,
  input = stemInputs(track),
): Promise<AudioBuffer> {
  return (await renderRinging(track, scene, bpm, rate, input, 0)).loop;
}

/** A sound that rings longer than this after the scene is held by its effects, not by its notes. */
const RING_SECONDS = 10;
const RING_FLOOR = 1e-5;
const RING_REST_SECONDS = 0.1;

/** The scene's loop, and what its notes still sound after its end. In the scene's own view that lies over the next round. */
export interface RingingSound { loop: AudioBuffer; ring?: AudioBuffer }

/** How many notes the engine takes for one track. */
const MOST_NOTES = 4096;

/** The clip's notes in every round of the scene. A note that is held over the end of the scene is let go there. */
function rounds<N extends { startBeat: number; durationBeats: number }>(notes: readonly N[], clip: number, sceneQn: number): N[] {
  const written: N[] = [];
  for (let round = 0; round < sceneQn; round += clip) {
    for (const note of notes) {
      const startBeat = round + note.startBeat;
      if (note.startBeat < clip && startBeat < sceneQn) written.push({ ...note, startBeat, durationBeats: Math.min(note.durationBeats, sceneQn - startBeat) });
    }
  }
  return written;
}

type Room = [Float32Array<ArrayBuffer>, Float32Array<ArrayBuffer>];
let work: Room | null = null;
/** A longer room is not kept: 16 MB, 43 seconds at 48 kHz. */
const KEEP_FRAMES = 2 * 1024 * 1024;

/** Two channels of this many frames, with what was left in them. New ones for each track cost a third of the wait for Play. */
function workRoom(frames: number): Room {
  if (work && work[0].length >= frames) return [work[0].subarray(0, frames), work[1].subarray(0, frames)];
  const room: Room = [new Float32Array(frames), new Float32Array(frames)];
  if (frames <= KEEP_FRAMES) work = room;
  return room;
}

export async function renderRinging(
  track: BrowserPluginTrack, scene: BrowserSceneRecord, bpm: number, rate: number,
  input = stemInputs(track), ringSeconds = RING_SECONDS,
): Promise<RingingSound> {
  const notes = input.midiNotes;
  if (!notes?.length) throw Error('This track has no notes yet, so there is nothing to freeze.');
  const bar = barsToQn(1, scene.timeSignature);
  const frames = Math.round(barsToSeconds(scene.bars ?? 4, bpm, scene.timeSignature) * rate);
  if (!(bpm > 0) || !Number.isSafeInteger(frames) || frames < 1 || frames > 8 * 1024 * 1024) {
    throw Error('This scene is too long to freeze in the browser. Shorten it, then try again.');
  }
  const { synth, zones, drums } = await offlineVoice(input);
  if (!usesGrimoire()) {
    // The standalone development build only ships the Web Audio synth.
    if (!synth || input.pluginId?.includes('drum')) throw Error('Sampler unavailable');
    const ctx = new OfflineAudioContext(2, frames, rate);
    const end = notes.reduce((value, note) => Math.max(value, note.startBeat + note.durationBeats), bar);
    const loop = Math.ceil(end / bar) * bar;
    for (let offset = 0; offset < (scene.bars ?? 4) * bar; offset += loop) {
      for (const note of notes) {
        playWebSynthNote({
          ctx, out: ctx.destination, preset: synth, midiNote: note.pitch, velocity: note.velocity,
          when: (offset + note.startBeat) * 60 / bpm, durationSec: Math.max(0.05, note.durationBeats * 60 / bpm),
        });
      }
    }
    return { loop: await renderOffline(ctx) };
  }

  const api = new WebAssembly.Instance(await grimoireModule()).exports;
  const memory = api.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw Error('The audio engine did not start. Reload the page, then try again.');
  function call(name: string, ...args: number[]): number {
    const fn = api[name];
    const result: unknown = typeof fn === 'function' && fn(...args);
    if (typeof result !== 'number' || !result) throw Error('The track could not be frozen. Try again.');
    return result;
  }
  call('transport_init', rate, Number(!!synth), Number(drums));
  let ptr: number;
  if (synth) {
    const wave = ['sine', 'triangle', 'sawtooth', 'square'];
    const filter = ['lowpass', 'bandpass', 'highpass'];
    ptr = call('synth_init', rate, wave.indexOf(synth.osc1Type), wave.indexOf(synth.osc2Type),
      synth.osc2DetuneCents, synth.osc2OctaveOffset, synth.osc2Mix, filter.indexOf(synth.filterType),
      synth.filterFreqHz, synth.filterQ, synth.filterEnvAmountHz, synth.attack, synth.decay, synth.sustain,
      synth.release, synth.gain, synth.vibratoHz ?? 0, synth.vibratoDepthCents ?? 0);
  } else {
    call('init', rate, Number(drums));
    for (const { low, root, high, bytes } of zones) {
      const address = call('input', bytes.byteLength);
      new Uint8Array(memory.buffer, address, bytes.byteLength).set(new Uint8Array(bytes));
      call('add_zone', low, root, high);
    }
    ptr = call('render');
  }
  // Each round of the clip is written out, so that the scene can end while its last notes go on.
  const written = ringSeconds > 0 ? rounds(notes, clipLength(notes, input.loopBeats, bar), barsToQn(scene.bars ?? 4, scene.timeSignature)) : null;
  // More notes than the engine takes at once: the scene as before, without its ring.
  const rings = written !== null && written.length <= MOST_NOTES;
  const most = rings ? Math.round(ringSeconds * rate) : 0;
  const loopBeats = rings ? bar * Math.ceil((((frames + most) / rate + 1) * bpm) / 60 / bar) : input.loopBeats ?? 0;
  call('transport_plan', bpm, bar, loopBeats);
  for (const n of rings ? written : notes) call('transport_note', n.pitch, n.velocity, n.startBeat, n.durationBeats);
  call('transport_finalize');
  call('transport_start', 0, 0);

  const block = 128;
  // No other rendering can come between here and the copies below, so all share one place to work in.
  const [left, right] = workRoom(frames + most);
  let heard = frames;
  const pcm = new Float32Array(memory.buffer, ptr, synth ? block : 2 * block);
  for (let frame = 0; frame < left.length && frame - heard < Math.max(1, RING_REST_SECONDS * rate); frame += block) {
    call('transport_process', frame);
    if (synth) call('synth_render', frame);
    else call('render');
    const count = Math.min(block, left.length - frame);
    left.set(pcm.subarray(0, count), frame);
    right.set(synth ? pcm.subarray(0, count) : pcm.subarray(block, block + count), frame);
    if (frame + count > frames && pcm.some((value) => Math.abs(value) > RING_FLOOR)) heard = frame + count;
  }
  const part = (from: number, to: number): AudioBuffer => {
    const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: rate, length: to - from });
    buffer.copyToChannel(left.subarray(from, to), 0);
    buffer.copyToChannel(right.subarray(from, to), 1);
    return buffer;
  };
  return { loop: part(0, frames), ...(heard > frames && most > 0 ? { ring: part(frames, heard) } : {}) };
}

/** The loop with its ring behind it, as a frozen track is kept: what lies past the scene's length is the ring. */
export function inOne({ loop, ring }: RingingSound): AudioBuffer {
  if (!ring) return loop;
  const whole = new AudioBuffer({ numberOfChannels: 2, sampleRate: loop.sampleRate, length: loop.length + ring.length });
  for (const channel of [0, 1]) {
    whole.copyToChannel(loop.getChannelData(channel), channel);
    whole.copyToChannel(ring.getChannelData(channel), channel, loop.length);
  }
  return whole;
}

// Browser OPFS persists the dry stereo stem as IEEE float WAV, preserving
// headroom and avoiding a second application of the track's gain or pan.
export function stemWav(audio: AudioBuffer, from = 0, frames = audio.length - from): ArrayBuffer {
  const bytes = new ArrayBuffer(44 + frames * 8);
  const data = new DataView(bytes);
  const tag = (i: number, text: string): void => new Uint8Array(bytes, i, 4).set(new TextEncoder().encode(text));
  tag(0, 'RIFF');
  data.setUint32(4, bytes.byteLength - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  data.setUint32(16, 16, true);
  data.setUint16(20, 3, true);
  data.setUint16(22, 2, true);
  data.setUint32(24, audio.sampleRate, true);
  data.setUint32(28, audio.sampleRate * 8, true);
  data.setUint16(32, 8, true);
  data.setUint16(34, 32, true);
  tag(36, 'data');
  data.setUint32(40, bytes.byteLength - 44, true);
  for (const channel of [0, 1]) {
    const pcm = audio.getChannelData(channel).subarray(from, from + frames);
    for (let i = 0; i < pcm.length; i++) {
      if (!Number.isFinite(pcm[i])) throw Error('The frozen sound of this track is damaged. Unfreeze it, then freeze it again.');
      data.setFloat32(44 + i * 8 + channel * 4, pcm[i], true);
    }
  }
  return bytes;
}
