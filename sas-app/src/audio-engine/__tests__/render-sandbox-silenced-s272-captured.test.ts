/**
 * The bridge's sandbox pass against REAL engine replies — the rule after the S-262 shape mismatch
 * (the app read `reasons` as string[]; the engine sends an object). Three scene.renderOnly replies
 * captured untruncated by sas-engine on the S-272 install (offline renders wait up to 30 s per block
 * for a slow sandboxed plugin): fixtures/s272/scene.renderOnly-{starved,clean,slow-waited}.json.
 * The next shape drift fails here.
 */
import * as fs from 'fs';
import * as path from 'path';

import { annotateSandboxSilencedRender, RENDER_SANDBOX_SILENCED, type SandboxSilencedFields } from '../render-sandbox-silenced';
import type { BridgeResult } from '../bridge-interface';

const captured = (name: string): SandboxSilencedFields & Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 's272', `scene.renderOnly-${name}.json`), 'utf8')) as SandboxSilencedFields & Record<string, unknown>;

let warn: jest.SpyInstance;
let debug: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  debug = jest.spyOn(console, 'debug').mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  debug.mockRestore();
});

describe('captured S-272 scene.renderOnly replies', () => {
  it('starved → refused: the plain sentence, retryable, and the exact log detail', () => {
    const data = captured('starved');
    expect(data.errorCode).toBe(RENDER_SANDBOX_SILENCED);
    const out = annotateSandboxSilencedRender({ ok: true, data } as BridgeResult<typeof data>, 'scene.renderOnly');
    expect(out.ok).toBe(true);
    expect(out.data).toMatchObject({ success: false, errorCode: RENDER_SANDBOX_SILENCED, errorMessage: 'TDR Nova dropped out during the render; try again.', retryable: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('track 1017 TDR Nova (#2): 51/58 blocks (87.9%) breaker+timeout, 0 re-hosts');
    expect(String(warn.mock.calls[0][0])).toContain('REFUSED (retryable)');
  });

  it('clean → untouched (the very same reply, nothing logged)', () => {
    const data = captured('clean');
    const input = { ok: true, data } as BridgeResult<typeof data>;
    expect(annotateSandboxSilencedRender(input, 'scene.renderOnly')).toBe(input);
    expect(warn).not.toHaveBeenCalled();
    expect(debug).not.toHaveBeenCalled();
  });

  it('slow-waited → untouched; its sandboxSlowBlocks is ONE debug line, never a warning or a behaviour', () => {
    const data = captured('slow-waited');
    const input = { ok: true, data } as BridgeResult<typeof data>;
    expect(annotateSandboxSilencedRender(input, 'scene.renderOnly')).toBe(input);
    expect(warn).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledTimes(1);
    expect(String(debug.mock.calls[0][0])).toContain('TDR Nova (#2) on track 1017: 3 slow blocks, 1728.6 ms waited (max 602.6 ms)');
  });
});
