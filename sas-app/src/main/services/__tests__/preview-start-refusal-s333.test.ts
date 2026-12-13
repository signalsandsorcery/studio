/**
 * @jest-environment node
 *
 * S-333 (the app half of S-241): a sample preview the engine refused to start. The immediate start is a typed,
 * retryable PluginError (details.reason RENDER_IN_PROGRESS while a scene render runs); a bar-quantised start that
 * fires after its caller returned shows a notice for a render running, logs a plugin loading (the engine client's
 * own notice already shows) and logs anything else — never dropped silently.
 */
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { PREVIEW_RENDER_REFUSED_MESSAGE, previewStartError, reportDeferredPreviewStart } from '../preview-start-refusal';

const RENDER = { ok: false as const, error: 'preview.play is refused while an offline render runs', errorCode: 'RENDER_IN_PROGRESS' };
const BUSY = { ok: false as const, error: 'Engine busy', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true };

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('previewStartError (the immediate start)', () => {
  it('a render running: reason RENDER_IN_PROGRESS, retryable, plain words', () => {
    const err = previewStartError(RENDER);
    expect(err).toBeInstanceOf(PluginError);
    expect(err.code).toBe('ENGINE_ERROR');
    expect(err.message).toBe(PREVIEW_RENDER_REFUSED_MESSAGE);
    expect(err.details).toEqual({ reason: 'RENDER_IN_PROGRESS', retryable: true });
  });

  it('a plugin loading: retryable with its code; anything else: the engine error, as before', () => {
    expect(previewStartError(BUSY).details).toEqual({ reason: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true });
    const other = previewStartError({ ok: false, error: 'no preview loaded' });
    expect(other.message).toBe('no preview loaded');
    expect(other.details).toBeUndefined();
    expect(previewStartError({ ok: false }).message).toBe('Failed to start preview');
  });
});

describe('reportDeferredPreviewStart (the bar-quantised start)', () => {
  it('a render running: an info notice', () => {
    const notice = jest.fn();
    reportDeferredPreviewStart(RENDER, notice);
    expect(notice).toHaveBeenCalledWith('One moment', PREVIEW_RENDER_REFUSED_MESSAGE);
  });

  it('a plugin loading and other failures are logged, not noticed; a started preview says nothing', () => {
    const notice = jest.fn();
    reportDeferredPreviewStart(BUSY, notice);
    reportDeferredPreviewStart({ ok: false, error: 'boom' }, notice);
    reportDeferredPreviewStart({ ok: true, data: { success: true } }, notice);
    expect(notice).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/plugin loads/));
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/boom/));
  });
});
