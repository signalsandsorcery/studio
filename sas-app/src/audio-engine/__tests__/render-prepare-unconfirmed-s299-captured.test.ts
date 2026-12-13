/**
 * S-299 — the REAL engine reply when a sandboxed plugin does not confirm its fresh prepare: every scene
 * render re-prepares its plugins from a clean state, and a sandboxed one must confirm it; when its host
 * doesn't in time, the engine renders NOTHING and refuses with RENDER_PREPARE_UNCONFIRMED.
 * fixtures/s299/scene.renderOnly-prepare-unconfirmed.json is sas-engine's capture, byte for byte (the
 * whole JSON-RPC reply, untruncated). A recapture is copied over it; the next shape drift fails here.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  annotateSandboxSilencedRender,
  isPrepareUnconfirmedRefusal,
  isRetryableRenderRefusal,
  isSandboxSilencedRefusal,
  prepareUnconfirmedMessage,
  RENDER_PREPARE_UNCONFIRMED,
  type SandboxSilencedFields,
} from '../render-sandbox-silenced';
import type { BridgeResult } from '../bridge-interface';
import type { PerformanceDeckRenderResult } from '../engine-client';

/** The reply as the app types it (the render result + the S-262 / S-299 fields). */
type CapturedResult = PerformanceDeckRenderResult & SandboxSilencedFields;

/** A fresh copy of the captured reply's `result` (each test may mutate its own). */
function captured(): CapturedResult {
  const reply = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 's299', 'scene.renderOnly-prepare-unconfirmed.json'), 'utf8')
  ) as { result: CapturedResult };
  return reply.result;
}

const SENTENCE = "Replika didn't get ready in time for the render; try again.";

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
});

describe('the captured RENDER_PREPARE_UNCONFIRMED reply', () => {
  it('is the shape the app keys on: success false + the code + the plugin names (and an outputPath anyway)', () => {
    const data = captured();
    expect(data).toMatchObject({ success: false, errorCode: RENDER_PREPARE_UNCONFIRMED, prepareUnconfirmed: ['Replika'], peakDb: -100, fileSizeBytes: 0 });
    // The engine fills outputPath in at the start of every render, this failure too: never a success signal.
    expect(typeof data.outputPath).toBe('string');
    expect(data.outputPath.length).toBeGreaterThan(0);
    expect(isPrepareUnconfirmedRefusal(data)).toBe(true);
    expect(isRetryableRenderRefusal(data)).toBe(true);
    expect(isSandboxSilencedRefusal(data)).toBe(false);
  });

  it('the bridge pass: the plain sentence naming the plugin, retryable, everything else as the engine sent it', () => {
    const data = captured();
    const engineMessage = data.errorMessage;
    const out = annotateSandboxSilencedRender({ ok: true, data } as BridgeResult<CapturedResult>, 'scene.renderOnly');
    expect(out.ok).toBe(true);
    expect(out.data).toEqual({ ...captured(), errorMessage: SENTENCE, retryable: true });
    // The engine's own wording (with its bound) goes to the main log, once.
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('[Render] scene.renderOnly: sandboxed plugin prepare not confirmed — render REFUSED (retryable): Replika');
    expect(line).toContain(String(engineMessage));
  });

  it('keyed on success / errorCode only: the same code on a reply that says success is not a refusal', () => {
    const data = { ...captured(), success: true };
    expect(isRetryableRenderRefusal(data)).toBe(false);
    const result = { ok: true, data } as BridgeResult<CapturedResult>;
    expect(annotateSandboxSilencedRender(result, 'scene.renderOnly')).toBe(result);
    expect(warn).not.toHaveBeenCalled();
  });

  it('names every plugin once; none named → "A plugin"', () => {
    expect(prepareUnconfirmedMessage(['Replika', 'Kontakt 8', 'Replika'], 'export')).toBe(
      "Replika and Kontakt 8 didn't get ready in time for the export; try again."
    );
    expect(prepareUnconfirmedMessage(['Replika', 'Kontakt 8', 'Diva'], 'freeze')).toBe(
      "Replika, Kontakt 8 and Diva didn't get ready in time for the freeze; try again."
    );
    const unnamed = { ...captured(), prepareUnconfirmed: undefined };
    const out = annotateSandboxSilencedRender({ ok: true, data: unnamed } as BridgeResult<CapturedResult>, 'scene.renderOnly');
    expect(out.data?.errorMessage).toBe("A plugin didn't get ready in time for the render; try again.");
    expect(prepareUnconfirmedMessage([null, 3, ''], 'render')).toBe("A plugin didn't get ready in time for the render; try again.");
  });
});
