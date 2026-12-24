/**
 * After the audio output was lost, one try to go on playing on the system default, for a user who follows it.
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

/** The system finishes moving its default, or waking the device, before the try. */
export const TRY_AFTER_MS = 1_000;
/** An output that held this long after a try is followed again when it is lost. */
export const SETTLED_MS = 60_000;

type SwitchReply = BridgeResult<{ success: boolean; switched?: boolean; deviceName?: string; error?: string }>;

export interface OutputLossFollowDeps {
  follows(): Promise<boolean>;
  useSystemDefault(): Promise<SwitchReply>;
  /** The engine plays on another device: what was read from the old one is stale. */
  switched(): void;
  toast(t: { type: 'info'; title: string; message: string; duration: number }): void;
  wait(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

export class OutputLossFollow {
  private trying = false;
  private triedAt: number | null = null;

  constructor(private readonly d: OutputLossFollowDeps) {}

  /** The engine said `deviceLost`. True when the song goes on at the system default by this try. */
  async onLost(): Promise<boolean> {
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
      });
      return true;
    } catch (err) {
      this.d.log(`[OutputLoss] the try failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    } finally {
      this.trying = false;
    }
  }
}

let shared: OutputLossFollow | null = null;

/** The app's own: the stored setting, the running engine and the toast manager. */
export function outputLossFollow(): OutputLossFollow {
  shared ??= new OutputLossFollow({
    follows: async () => (await (await import('./audio-routing-service')).readAudioRoutingConfig()).followSystemDefault !== false,
    useSystemDefault: async () => (await (await import('../../audio-engine/engine-client')).getSharedEngine()).useSystemDefaultAudioDevice(),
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
