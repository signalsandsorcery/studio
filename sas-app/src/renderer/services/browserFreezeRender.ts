import { barsToQn, barsToSeconds } from '../../shared/utils/time-signature';
import { normalizeMidiNotes, type TrackControlState } from './browserAudioEngine';
import { grimoireModule, usesGrimoire } from './browserGrimoireControl';
import { offlineVoice } from './browserGrimoireSampler';
import { getBrowserPluginStateStore, type BrowserPluginTrack } from './browserPluginState';
import { playWebSynthNote } from './browserPolySynth';
import type { BrowserSceneRecord } from './browserProjectPersistence';

export function stemInputs(track: BrowserPluginTrack): TrackControlState {
  const clip = getBrowserPluginStateStore().get(track.pluginId, `track:${track.id}:midi`, track.sceneId);
  const midiNotes = normalizeMidiNotes(clip);
  let loopBeats = 0;
  if (clip && typeof clip === 'object' && 'endTime' in clip && typeof clip.endTime === 'number' &&
      'tempo' in clip && typeof clip.tempo === 'number') {
    const start = 'startTime' in clip && typeof clip.startTime === 'number' ? clip.startTime : 0;
    const span = (clip.endTime - start) * clip.tempo / 60;
    if (Number.isFinite(span) && span > 0 && midiNotes.every(n => n.startBeat < span)) loopBeats = span;
  }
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
): Promise<AudioBuffer> {
  const input = stemInputs(track);
  const notes = input.midiNotes;
  if (!notes?.length) throw Error('Track has no MIDI notes');
  const bar = barsToQn(1, scene.timeSignature);
  const frames = Math.round(barsToSeconds(scene.bars ?? 4, bpm, scene.timeSignature) * rate);
  if (!(bpm > 0) || !Number.isSafeInteger(frames) || frames < 1 || frames > 8 * 1024 * 1024) {
    throw Error('Stem exceeds the Web render limit');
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
    return ctx.startRendering();
  }

  const api = new WebAssembly.Instance(await grimoireModule()).exports;
  const memory = api.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw Error('Missing Grimoire memory');
  function call(name: string, ...args: number[]): number {
    const fn = api[name];
    const result: unknown = typeof fn === 'function' && fn(...args);
    if (typeof result !== 'number' || !result) throw Error(`Grimoire stem render failed at ${name}`);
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
  call('transport_plan', bpm, bar, input.loopBeats ?? 0);
  for (const n of notes) call('transport_note', n.pitch, n.velocity, n.startBeat, n.durationBeats);
  call('transport_finalize');
  call('transport_start', 0, 0);

  const buffer = new AudioBuffer({ numberOfChannels: 2, sampleRate: rate, length: frames });
  const block = 128;
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const pcm = new Float32Array(memory.buffer, ptr, synth ? block : 2 * block);
  for (let frame = 0; frame < frames; frame += block) {
    call('transport_process', frame);
    if (synth) call('synth_render', frame);
    else call('render');
    const count = Math.min(block, frames - frame);
    left.set(pcm.subarray(0, count), frame);
    right.set(synth ? pcm.subarray(0, count) : pcm.subarray(block, block + count), frame);
  }
  return buffer;
}

// Browser OPFS persists the dry stereo stem as IEEE float WAV, preserving
// headroom and avoiding a second application of the track's gain or pan.
export function stemWav(audio: AudioBuffer): ArrayBuffer {
  const bytes = new ArrayBuffer(44 + audio.length * 8);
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
    const pcm = audio.getChannelData(channel);
    for (let i = 0; i < pcm.length; i++) {
      if (!Number.isFinite(pcm[i])) throw Error('Invalid stem sample');
      data.setFloat32(44 + i * 8 + channel * 4, pcm[i], true);
    }
  }
  return bytes;
}
