/**
 * S-262 — RENDER_SANDBOX_SILENCED (engine half by sas-engine): every render path says the same
 * plain sentence naming the plugin, marks it retryable, and logs any silencing — also below the
 * refusal threshold, when the render was kept.
 */
import {
  RENDER_SANDBOX_SILENCED,
  RetryableRenderError,
  annotateSandboxSilencedRender,
  isSandboxSilencedRefusal,
  sandboxSilencedDetail,
  sandboxSilencedMessage,
  silencedPluginNames,
  type SandboxSilencedEntry,
  type SandboxSilencedFields,
} from '../render-sandbox-silenced';

const KONTAKT: SandboxSilencedEntry = {
  trackId: '3500', plugin: 'Kontakt 8', instanceId: 12, blocks: 250, silenced: 3, fraction: 0.012, reasons: ['breaker'], respawns: 0,
};
const SERUM: SandboxSilencedEntry = { trackId: '3504', plugin: 'Serum', fraction: 0.5, reasons: ['timeout', 'detached'], respawns: 1 };

let warn: jest.SpyInstance;
beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('the wording', () => {
  it('names each plugin once', () => {
    expect(silencedPluginNames([KONTAKT])).toBe('Kontakt 8');
    expect(silencedPluginNames([KONTAKT, { ...KONTAKT, instanceId: 13 }, SERUM])).toBe('Kontakt 8 and Serum');
    expect(silencedPluginNames([KONTAKT, SERUM, { trackId: 'x', plugin: 'Diva' }])).toBe('Kontakt 8, Serum and Diva');
    expect(silencedPluginNames([])).toBe('A plugin');
    expect(silencedPluginNames(undefined)).toBe('A plugin');
  });

  it('one sentence per kind of work', () => {
    expect(sandboxSilencedMessage([KONTAKT], 'freeze')).toBe('Kontakt 8 dropped out during the freeze; try again.');
    expect(sandboxSilencedMessage([KONTAKT], 'export')).toBe('Kontakt 8 dropped out during the export; try again.');
  });

  it('the log detail carries blocks, fraction, reasons and re-hosts', () => {
    expect(sandboxSilencedDetail([KONTAKT, SERUM])).toBe(
      'track 3500 Kontakt 8 (#12): 3/250 blocks (1.2%) breaker, 0 re-hosts; track 3504 Serum: (50.0%) timeout+detached, 1 re-host'
    );
  });
});

describe('annotateSandboxSilencedRender (the bridge pass over every render reply)', () => {
  const ok = <T,>(data: T): { ok: true; data: T } => ({ ok: true, data });

  it('a refusal: the plain sentence replaces the engine text, retryable, and the detail is logged', () => {
    const refused: SandboxSilencedFields = {
      success: false, errorCode: RENDER_SANDBOX_SILENCED, errorMessage: 'sandbox silenced 1.2% (>= 1%)', sandboxSilenced: [KONTAKT],
    };
    const r = annotateSandboxSilencedRender(ok(refused), 'scene.renderOnly 3398');
    expect(isSandboxSilencedRefusal(r.data)).toBe(true);
    expect(r.data).toMatchObject({ errorMessage: 'Kontakt 8 dropped out during the render; try again.', retryable: true, errorCode: RENDER_SANDBOX_SILENCED });
    expect(String(warn.mock.calls[0][0])).toContain('render REFUSED (retryable): track 3500 Kontakt 8 (#12)');
  });

  it('silencing below the threshold: the render is kept untouched and the detail logged', () => {
    const kept: SandboxSilencedFields = { success: true, sandboxSilenced: [{ ...KONTAKT, silenced: 1, fraction: 0.004 }] };
    const input = ok(kept);
    const r = annotateSandboxSilencedRender(input, 'scene.renderOnly 3398');
    expect(r).toBe(input);
    expect(String(warn.mock.calls[0][0])).toContain('below the refusal threshold — kept');
  });

  it('anything else passes through silently (other failures, transport errors, clean renders)', () => {
    const cancelled = ok<SandboxSilencedFields>({ success: false, errorCode: 'RENDER_CANCELLED' });
    expect(annotateSandboxSilencedRender(cancelled, 'x')).toBe(cancelled);
    const transport = { ok: false as const, error: 'timeout' };
    expect(annotateSandboxSilencedRender(transport, 'x')).toBe(transport);
    const clean = ok<SandboxSilencedFields>({ success: true });
    expect(annotateSandboxSilencedRender(clean, 'x')).toBe(clean);
    expect(warn).not.toHaveBeenCalled();
  });

  it('RetryableRenderError is an Error that says it is retryable', () => {
    const e = new RetryableRenderError('edge failed');
    expect(e).toBeInstanceOf(Error);
    expect(e.retryable).toBe(true);
    expect(e.message).toBe('edge failed');
  });
});
