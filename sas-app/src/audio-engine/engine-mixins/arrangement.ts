import type { BridgeResult } from '../bridge-interface';
import type { EngineClientCore } from '../engine-client-core';
import { retryWhileEngineBusy, STOP_RETRY } from '../engine-busy';
import type {
  ArrangementBuildResult,
  ArrangementBusFxHosting,
  ArrangementBusMix,
  ArrangementLoopRange,
  ArrangementLoopRangeResult,
  ArrangementPatch,
  ArrangementPatchResult,
  ArrangementPlayResult,
  ArrangementPosition,
  ArrangementRenderLockResult,
  ArrangementRenderParams,
  PluginHostMix,
  ArrangementRenderStartResult,
  ArrangementRenderStatusResult,
  ArrangementSceneMix,
  ArrangementSceneMixResult,
  ArrangementState,
  ArrangementTrackMix,
  EngineTimelinePlan,
} from '../arrangement-types';
import type {
  ArrangementApplyOpsParams,
  ArrangementDocReply,
  ArrangementMutationReply,
  ArrangementStepParams,
  ArrangementUndoRemoteParams,
} from '../arrangement-doc-rpc';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** A whole-plan build (wait: true) instantiates every bus plugin before returning. */
const BUILD_TIMEOUT_MS = 120_000;
/** A patch may re-instantiate a bus chain (a short reload). */
const PATCH_TIMEOUT_MS = 60_000;
/** Play waits on the D-039 handoff (two device callbacks, bounded). */
const PLAY_TIMEOUT_MS = 10_000;

/**
 * Arrangement Edit methods (`arrangement.*`, sas-audio-engine/docs/
 * arrangement-rpc.md; reconciled to the engine's v3 C++ — async build, render
 * jobs, frame loop ranges) for EngineClient. Thin pass-throughs: the engine
 * validates the plan and enforces D-039 (one playback owner) itself; errors
 * surface as BridgeResult.errorCode (the spec's §7 codes + v3's, or
 * METHOD_NOT_FOUND for a method an older engine lacks).
 *
 * Addressing is by trackKey / busKey only — engine ids never leave the engine.
 */
export function ArrangementMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
    /**
     * S-522: `arrangementId` is the Rust core's additive param (it cues that arrangement from the document; the C++
     * engine plays its one built plan and never gets it). Sent only when given, so a legacy call is unchanged.
     */
    async arrangementPlay(opts: { fromSeconds?: number; arrangementId?: string } = {}): Promise<BridgeResult<ArrangementPlayResult>> {
      return this.callMethodWithTimeout<ArrangementPlayResult>(
        'arrangement.play',
        {
          ...(opts.fromSeconds !== undefined ? { fromSeconds: opts.fromSeconds } : {}),
          ...(opts.arrangementId !== undefined ? { arrangementId: opts.arrangementId } : {}),
        },
        PLAY_TIMEOUT_MS
      );
    }

    async arrangementStop(
      opts: { returnToStart?: boolean } = {}
    ): Promise<BridgeResult<{ playing: false; positionSeconds: number }>> {
      // S-130: a Stop is never refused — retried through an engine stall until it lands.
      return retryWhileEngineBusy(
        () =>
          this.callMethod<{ playing: false; positionSeconds: number }>(
            'arrangement.stop',
            opts.returnToStart ? { returnToStart: true } : {}
          ),
        STOP_RETRY
      );
    }

    async arrangementSetPosition(seconds: number, opts?: { rollIn?: boolean }): Promise<BridgeResult<{ positionSeconds: number }>> {
      // S-224: `rollIn` only when asked (engines with capabilities.seekRollIn); without it, a seek as before.
      return this.callMethod<{ positionSeconds: number }>('arrangement.setPosition', { seconds, ...(opts?.rollIn ? { rollIn: true } : {}) });
    }

    async arrangementGetPosition(): Promise<BridgeResult<ArrangementPosition>> {
      return this.callMethod<ArrangementPosition>('arrangement.getPosition', {});
    }

    async arrangementGetState(): Promise<BridgeResult<ArrangementState>> {
      return this.callMethod<ArrangementState>('arrangement.getState', {});
    }

    /** v3: an asynchronous render job (arrangementRenderProgress / arrangementRenderComplete). */
    async arrangementRenderStart(params: ArrangementRenderParams): Promise<BridgeResult<ArrangementRenderStartResult>> {
      return this.callMethod<ArrangementRenderStartResult>('arrangement.renderStart', params as unknown as Record<string, unknown>);
    }

    /** v3 */
    async arrangementRenderCancel(
      jobId: string
    ): Promise<BridgeResult<{ jobId: string; cancelling: boolean; status?: string }>> {
      return this.callMethod<{ jobId: string; cancelling: boolean; status?: string }>('arrangement.renderCancel', { jobId });
    }

    /** v3: running progress, or the completion payload (the last 8 jobs are kept). */
    async arrangementRenderStatus(jobId: string): Promise<BridgeResult<ArrangementRenderStatusResult>> {
      return this.callMethod<ArrangementRenderStatusResult>('arrangement.renderStatus', { jobId });
    }

    /** S-109: `host` (Dry/Wet), `rawDigest` / `fullDigest` as plugin.getStateDigests. */
    async arrangementGetBusFxState(
      busKey: string,
      fxIndex: number
    ): Promise<BridgeResult<{ rawState: string; bytes?: number; host?: PluginHostMix | null; rawDigest?: string; fullDigest?: string } & ArrangementBusFxHosting>> {
      return this.callMethod<{ rawState: string; bytes?: number; host?: PluginHostMix | null; rawDigest?: string; fullDigest?: string } & ArrangementBusFxHosting>('arrangement.getBusFxState', {
        busKey,
        fxIndex,
      });
    }

    /**
     * Opens the ARRANGEMENT instance's editor. The app enforces one editor per
     * bus across both Edits (the engine does not). Closing by the user fires
     * `arrangementBusFxEditorClosed` with the state.
     */
    async arrangementShowBusFxEditor(busKey: string, fxIndex: number): Promise<BridgeResult<{ ok: true } & ArrangementBusFxHosting>> {
      return this.callMethod<{ ok: true } & ArrangementBusFxHosting>('arrangement.showBusFxEditor', { busKey, fxIndex });
    }

    /** v3: closes without the closed event — read getBusFxState after to capture the state. */
    async arrangementHideBusFxEditor(busKey: string, fxIndex: number): Promise<BridgeResult<{ ok: true; closed: boolean }>> {
      return this.callMethod<{ ok: true; closed: boolean }>('arrangement.hideBusFxEditor', { busKey, fxIndex });
    }

    /** Pushes `arrangementLevels` events while on (default every 66 ms; 16..1000). */
    /**
     * S-593: the core's `arrangement.setHearWithout {sceneGains}` (ADR 0008 D2): `true` plays the arrangement without
     * its scene gains and scene levels, `false` with them. A session switch: the document never changes, nothing is
     * persisted, a cued arrangement is re-planned in place. Answers `{sceneGains}`. The retired engine never served it.
     */
    async arrangementSetHearWithout(sceneGains: boolean): Promise<BridgeResult<{ sceneGains: boolean }>> {
      return this.callMethod<{ sceneGains: boolean }>('arrangement.setHearWithout', { sceneGains });
    }

    async arrangementSetLevelStreaming(
      enabled: boolean,
      intervalMs?: number
    ): Promise<BridgeResult<{ enabled: boolean; intervalMs?: number }>> {
      return this.callMethod<{ enabled: boolean; intervalMs?: number }>(
        'arrangement.setLevelStreaming',
        intervalMs !== undefined ? { enabled, intervalMs } : { enabled }
      );
    }

    /** Loop-this-instance, in integer PLAN FRAMES (0 ≤ start < end ≤ lengthFrames), or `{clear: true}`. */
    /** S-522: `arrangementId` (the Rust core's additive param: it cues that arrangement first) only when given. */
    async arrangementSetLoopRange(range: ArrangementLoopRange, arrangementId?: string): Promise<BridgeResult<ArrangementLoopRangeResult>> {
      return this.callMethod<ArrangementLoopRangeResult>(
        'arrangement.setLoopRange',
        arrangementId !== undefined ? { ...range, arrangementId } : (range as unknown as Record<string, unknown>)
      );
    }

    /** Counted per kind: every held:true needs a matching held:false. */
    async arrangementSetRenderLock(held: boolean, kind?: string): Promise<BridgeResult<ArrangementRenderLockResult>> {
      return this.callMethod<ArrangementRenderLockResult>(
        'arrangement.setRenderLock',
        kind !== undefined ? { held, kind } : { held }
      );
    }

    // S-477: the core's arrangement document methods (sas-engine-core arr_ops.rs; the C++ engine answers
    // METHOD_NOT_FOUND). Thin pass-throughs with no timeout of their own: sendRequest gives the four mutating
    // ones 9 s (rpcTimeoutFor). Callers go through ArrangementDocClient (arrangement-doc-client.ts), which
    // carries baseSeq, the busy retry and the timeout re-read.

    /** `{seq, doc}`: the committed state; `seq` is the head (the next step's baseSeq). */
    async arrangementGetDoc(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>> {
      return this.callMethod<ArrangementDocReply>('arrangement.getDoc', { arrangementId });
    }

    async arrangementApplyOps(params: ArrangementApplyOpsParams): Promise<BridgeResult<ArrangementMutationReply>> {
      return this.callMethod<ArrangementMutationReply>('arrangement.applyOps', { ...params });
    }

    async arrangementUndo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> {
      return this.callMethod<ArrangementMutationReply>('arrangement.undo', { ...params });
    }

    async arrangementRedo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> {
      return this.callMethod<ArrangementMutationReply>('arrangement.redo', { ...params });
    }

    async arrangementUndoRemoteBatch(params: ArrangementUndoRemoteParams): Promise<BridgeResult<ArrangementMutationReply>> {
      return this.callMethod<ArrangementMutationReply>('arrangement.undoRemoteBatch', { ...params });
    }
  };
}
