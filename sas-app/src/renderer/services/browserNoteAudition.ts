/**
 * The sound of a note as it is drawn: short, one at a time, with the track's own sound, fader, pan and mute. It has a
 * voice of its own, so it never touches the transport or the voices that play the scene. Silent again within a second.
 */

import { createCoreFader, disconnectCoreFader, setCoreFader, type CoreFader } from './browserCoreFader';
import { clockLag } from './browserFade';
import type { BrowserFxInsert } from './browserFxInsert';
import { usesGrimoire } from './browserGrimoireControl';
import { openTrackVoice, trackVoiceId } from './browserGrimoireSampler';
import type { TrackControlState } from './browserAudioEngine';

/** The key is held for this long at most; the sound may ring until the gate closes. */
const HELD_SECONDS = 0.5;
const SHORTEST_SECONDS = 0.06;
const GATE_CLOSES_SECONDS = 0.8;
const FADE_SECONDS = 0.05;
const LEAD_SECONDS = 0.03;
/** A note whose sound took longer than this to load is not played late: the next one will be on time. */
const TOO_LATE_MS = 1000;
/** A worklet voice is kept this long, so notes drawn in a row start at once. */
const KEEP_VOICE_MS = 15_000;

export interface AuditionedNote {
  pitch: number;
  /** 0 to 1. */
  velocity: number;
  seconds: number;
}

export interface AuditionRequest {
  ctx: AudioContext;
  /** The panel's bus: after the track's own fader and mute. */
  bus: AudioNode;
  track: TrackControlState;
  /** The track's effects, before its fader. */
  effects: BrowserFxInsert | null;
  note: AuditionedNote;
  /** Plays the note in the build without Grimoire. */
  playWithoutGrimoire: (out: AudioNode, when: number, seconds: number) => void;
}

interface Channel {
  ctx: AudioContext;
  id: string;
  fader: CoreFader;
  gate: GainNode;
  node?: AudioWorkletNode;
  close: () => void;
}

export class BrowserNoteAudition {
  private run = 0;
  private channel: Channel | null = null;
  private timers: Array<ReturnType<typeof setTimeout>> = [];

  async play({ ctx, bus, track, effects, note, playWithoutGrimoire }: AuditionRequest): Promise<void> {
    const run = ++this.run;
    const asked = performance.now();
    this.hush();
    // A browser may hold this back until the next click. The note is then too old to play.
    if (ctx.state !== 'running') await ctx.resume();
    if (run !== this.run) return;
    const channel = await this.open(ctx, track, run);
    if (!channel || run !== this.run || performance.now() - asked > TOO_LATE_MS) return;

    setCoreFader(ctx, channel.fader, track.volume, track.pan, true, true);
    if (effects) {
      effects.routeTo(channel.fader.input);
      channel.node?.disconnect();
      channel.node?.connect(effects.input);
    }
    channel.gate.disconnect();
    channel.gate.connect(bus);
    const when = ctx.currentTime + LEAD_SECONDS;
    const seconds = Math.min(HELD_SECONDS, Math.max(SHORTEST_SECONDS, note.seconds));
    const { gain } = channel.gate;
    gain.cancelScheduledValues(ctx.currentTime);
    gain.setValueAtTime(0, ctx.currentTime);
    gain.setValueAtTime(1, when);
    gain.setValueAtTime(1, when + GATE_CLOSES_SECONDS);
    gain.linearRampToValueAtTime(0, when + GATE_CLOSES_SECONDS + FADE_SECONDS);
    if (channel.node) {
      const frame = Math.ceil(when * ctx.sampleRate);
      channel.node.port.postMessage({ type: 'reset' });
      channel.node.port.postMessage({ type: 'notes', notes: [
        { id: 1, key: note.pitch, velocity: note.velocity, frame, end: frame + Math.round(seconds * ctx.sampleRate) },
      ] });
    } else {
      playWithoutGrimoire(effects?.input ?? channel.fader.input, when, seconds);
    }
    this.timers = [setTimeout(() => this.drop(channel), channel.node ? KEEP_VOICE_MS : 1000)];
  }

  /** Ends the note that sounds now. */
  private hush(): void {
    for (const timer of this.timers.splice(0)) clearTimeout(timer);
    const { channel } = this;
    if (!channel) return;
    const now = channel.ctx.currentTime + clockLag(channel.ctx);
    const { gain } = channel.gate;
    const was = gain.value;
    gain.cancelScheduledValues(now);
    gain.setValueAtTime(was, now);
    gain.linearRampToValueAtTime(0, now + 0.01);
    if (channel.node) {
      // Kept for the next note; let go if none comes.
      this.timers = [setTimeout(() => this.drop(channel), KEEP_VOICE_MS)];
    } else {
      this.channel = null;
      setTimeout(channel.close, 100);
    }
  }

  private drop(channel: Channel): void {
    if (this.channel === channel) this.channel = null;
    channel.close();
  }

  private async open(ctx: AudioContext, track: TrackControlState, run: number): Promise<Channel | null> {
    const id = usesGrimoire() ? await trackVoiceId(track) : 'web';
    if (run !== this.run) return null;
    if (this.channel && this.channel.ctx === ctx && this.channel.id === id) return this.channel;
    if (this.channel) this.drop(this.channel);
    const voice = usesGrimoire() ? await openTrackVoice(ctx, id) : null;
    const fader = voice?.fader ?? createCoreFader(ctx);
    const gate = ctx.createGain();
    gate.gain.value = 0;
    fader.output.connect(gate);
    const channel: Channel = {
      ctx, id, fader, gate, node: voice?.node,
      close: () => {
        gate.disconnect();
        if (voice) voice.close();
        else disconnectCoreFader(fader);
      },
    };
    // Another note came while this one's sound was loading.
    if (run !== this.run) { channel.close(); return null; }
    this.channel = channel;
    return channel;
  }
}
