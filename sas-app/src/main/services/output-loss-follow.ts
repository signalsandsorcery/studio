/**
 * After the audio output was lost, for a user who follows the system default: a device that was taken away while something
 * played stays silent until the user says where to go on; for any other loss, one try to go on by itself.
 *
 * **Taken away while something played** (headphones pulled out, a USB or Bluetooth device gone): as on a phone, the music
 * must not come out of the speaker by itself. A notice stays (it takes the place of the engine's), with one button that names where it goes on. Until it is
 * pressed, or an output is chosen in Settings, the window does not hear that the system moved its default, so it cannot
 * follow. The system often moves its default before the engine misses the device: a move while something plays therefore
 * waits {@link LOSS_FOLLOWS_WITHIN_MS} for the loss.
 *
 * The engine never changes its output by itself: after a loss, also of an output nobody plays on, it is silent until a client picks one. A loss
 * does not always mean the device went away: another program changed its sample rate, or its driver dropped the stream
 * when the computer woke up. Then no default changes and nobody would pick. Following the system default is a promise
 * to play there, so the app asks for it:
 * - only while the user follows the system default, never for an output picked by name;
 * - once per loss, and not again when the output is lost within {@link SETTLED_MS} of a try, so a device that keeps
 *   dropping is left alone;
 * - never while a take is recorded (the engine refuses the switch, and that is the one try).
 *
 * When the try fails, the notice of the loss stands, and "Use this output again" in Settings does it by hand.
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { ToastOptions } from '../toast-helper';

/** The system finishes moving its default, or waking the device, before the try. */
export const TRY_AFTER_MS = 1_000;
/** An output that held this long after a try is followed again when it is lost. */
export const SETTLED_MS = 60_000;

/**
 * Only to tell a pull from a change. The system moves its default at once when a device goes, and the engine looks every
 * 50 ms, at its device and at the default: its word of the loss comes at the next look, or after the request it is
 * answering. A default that somebody moved during a song is followed this much later.
 */
export const LOSS_FOLLOWS_WITHIN_MS = 250;
/** One place for all that is told about one loss: the engine's notice, then what comes of it, in its stead. */
export const LOST_TOAST_KEY = 'output-lost';

type SwitchReply = BridgeResult<{ success: boolean; switched?: boolean; deviceName?: string; error?: string }>;

export interface OutputLossFollowDeps {
  follows(): Promise<boolean>;
  useSystemDefault(): Promise<SwitchReply>;
  /** The engine plays on another device: what was read from the old one is stale. */
  switched(): void;
  /** Something plays, or did when the output was lost: the song runs on without an output. */
  playing(): Promise<boolean>;
  /** The output that the system would play on now, by its name. */
  defaultName(): Promise<string | null>;
  toast(t: Pick<ToastOptions, 'title' | 'message' | 'duration' | 'action' | 'key'> & { type: 'info' | 'warning' }): void;
  wait(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

export class OutputLossFollow {
  private trying = false;
  private triedAt: number | null = null;
  /** Taken away while something played: silent until the user chooses. */
  private held: { headphones: boolean } | null = null;
  /** The question whether this loss is held, while it is being answered. */
  private deciding: Promise<void> = Promise.resolve();

  constructor(private readonly d: OutputLossFollowDeps) {}

  /** The engine said `deviceLost`. True when the song goes on at the system default by this try. */
  async onLost(reason?: unknown): Promise<boolean> {
    const deciding = this.decide(reason);
    this.deciding = deciding.then(() => undefined, () => undefined);
    if (await deciding) {
      await this.d.wait(TRY_AFTER_MS);
      await this.tellHeld();
      return false;
    }
    const last = this.triedAt;
    if (this.trying || (last !== null && this.d.now() - last < SETTLED_MS)) {
      this.d.log('[OutputLoss] lost again right after a try: left to the user');
      return false;
    }
    this.trying = true;
    try {
      await this.d.wait(TRY_AFTER_MS);
      // Read after the wait: the user may have picked an output meanwhile.
      if (!(await this.d.follows())) return false;
      this.triedAt = this.d.now();
      const r = await this.d.useSystemDefault();
      if (!r.ok || !r.data?.success) {
        this.d.log(`[OutputLoss] the system default was refused: ${(r.ok ? r.data?.error : r.error) ?? 'no reason given'}`);
        return false;
      }
      // Somebody was faster (the default moved, and the window followed it): told there.
      if (r.data.switched !== true) return false;
      this.d.switched();
      this.d.toast({
        type: 'info',
        title: 'Sound is back',
        message: `The output is now ${r.data.deviceName ?? 'the system default'}.`,
        duration: 6000,
        key: LOST_TOAST_KEY,
      });
      return true;
    } catch (err) {
      this.d.log(`[OutputLoss] the try failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      this.trying = false;
    }
  }

  /** The system plays on another output now. `follow` tells the window, which moves the engine there. */
  async onDefaultChanged(follow: () => void): Promise<void> {
    await this.deciding;
    if (!this.held && (await this.d.playing().catch(() => false))) {
      await this.d.wait(LOSS_FOLLOWS_WITHIN_MS);
      await this.deciding;
    }
    if (this.held) await this.tellHeld();
    else follow();
  }

  /** The user said where to play, by the button, in Settings or by a command. The notice of the loss gives way. */
  chosen(deviceName?: string): void {
    if (!this.held) return;
    this.held = null;
    this.d.toast({ type: 'info', title: 'Sound is back', message: `The output is now ${deviceName ?? 'the chosen one'}.`, duration: 6000, key: LOST_TOAST_KEY });
  }

  private async decide(reason: unknown): Promise<boolean> {
    // Headphones that share their device with the speaker: the engine tells this only when something was heard.
    const headphones = reason === 'headphonesUnplugged';
    // Another program changed the device: it is still there, and going on by itself is right.
    if (!headphones && reason !== 'notAlive') return false;
    if (!(await this.d.follows())) return false;
    if (!headphones && !(await this.d.playing())) return false;
    this.held = { headphones };
    return true;
  }

  private async tellHeld(): Promise<void> {
    const name = this.held?.headphones === false ? await this.d.defaultName().catch(() => null) : null;
    // Read after the wait: the user may have chosen meanwhile.
    if (!this.held) return;
    this.d.toast({
      type: 'warning',
      title: this.held.headphones ? 'Headphones unplugged' : 'Audio output gone',
      message: 'The song is silent, so that it does not play out loud by itself.',
      duration: 0,
      key: LOST_TOAST_KEY,
      action: { label: this.held.headphones ? 'Play on the speaker' : `Play on ${name ?? 'the system output'}`, id: 'use-system-output' },
    });
  }
}

let shared: OutputLossFollow | null = null;

/** The app's own: the stored setting, the running engine and the toast manager. */
export function outputLossFollow(): OutputLossFollow {
  shared ??= new OutputLossFollow({
    follows: async () => (await (await import('./audio-routing-service')).readAudioRoutingConfig()).followSystemDefault !== false,
    useSystemDefault: async () => (await (await import('../../audio-engine/engine-client')).getSharedEngine()).useSystemDefaultAudioDevice(),
    playing: async () => {
      const state = await (await (await import('../../audio-engine/engine-client')).getSharedEngine()).transportGetState();
      return state.ok && state.data?.isPlaying === true;
    },
    defaultName: async () => {
      const list = await (await (await import('../../audio-engine/engine-client')).getSharedEngine()).listOutputDevices();
      return (list.ok && list.data?.devices.find((device) => device.isDefault)?.name) || null;
    },
    switched: () => {
      void import('./engine-sample-rate').then((m) => m.invalidateEngineSampleRateCache()).catch(() => undefined);
    },
    toast: (t) => {
      void import('../toast-helper').then((m) => m.showToast(t)).catch(() => undefined);
    },
    wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (line) => console.warn(line),
  });
  return shared;
}
