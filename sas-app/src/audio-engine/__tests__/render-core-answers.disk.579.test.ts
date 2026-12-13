/**
 * #579 (D-872): the engine core's free-space refusal of a render (render.rs `RENDER_DISK_SPACE`, before a byte is
 * written) reaches every render path (scene export, freeze, bounce, layer stems, deck B) in the user's words, with
 * the code kept for tools (D-499).
 */
import { annotateCoreRenderAnswers } from '../render-core-answers';
import type { BridgeResult } from '../bridge-interface';

type Reply = { success?: boolean; errorCode?: string; errorMessage?: string; outputPath?: string; details?: unknown };

describe('#579 the bridge words RENDER_DISK_SPACE', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('replaces the raw byte counts with the requirement, the sizes and the remedy; keeps the code', () => {
    const raw: BridgeResult<Reply> = {
      ok: true,
      data: { success: false, errorCode: 'RENDER_DISK_SPACE', errorMessage: 'Not enough disk space to render: 1500000000 bytes needed, 200000000 free' },
    };
    const out = annotateCoreRenderAnswers(raw, 'scene.renderOnly s1');
    expect(out.ok).toBe(true);
    expect(out.data?.errorCode).toBe('RENDER_DISK_SPACE');
    expect(out.data?.success).toBe(false);
    expect(out.data?.errorMessage).toMatch(/^Not enough free disk space to render this audio\. It needs about 1\.5 GB, and only 200 MB is free\. Free up space/);
    expect(out.data?.errorMessage).toContain('System requirements: https://signalsandsorcery.com/system-requirements/');
  });

  it('core S-579: the sizes come from details; a full disk mid-write (details.why only) is worded without numbers', () => {
    const pre = annotateCoreRenderAnswers<Reply>(
      { ok: true, data: { success: false, errorCode: 'RENDER_DISK_SPACE', errorMessage: 'words', details: { why: 'noSpace', neededBytes: 2_500_000_000, freeBytes: 300_000_000 } } },
      'scene.renderOnly s1'
    );
    expect(pre.data?.errorMessage).toMatch(/^Not enough free disk space to render this audio\. It needs about 2\.5 GB, and only 300 MB is free\. Free up/);
    const mid = annotateCoreRenderAnswers<Reply>(
      { ok: true, data: { success: false, errorCode: 'RENDER_DISK_SPACE', errorMessage: 'Not enough disk space to render: the disk filled up while writing the render\'s file', details: { why: 'noSpace' } } },
      'scene.renderOnly s1'
    );
    expect(mid.data?.errorCode).toBe('RENDER_DISK_SPACE');
    expect(mid.data?.errorMessage).toMatch(/^Not enough free disk space to render this audio\. Free up space/);
  });

  it('an unparseable message is still worded (no numbers)', () => {
    const out = annotateCoreRenderAnswers<Reply>({ ok: true, data: { success: false, errorCode: 'RENDER_DISK_SPACE', errorMessage: '?' } }, 'c');
    expect(out.data?.errorMessage).toMatch(/^Not enough free disk space to render this audio\. Free up space/);
  });

  it('other replies pass through unchanged', () => {
    const okReply: BridgeResult<Reply> = { ok: true, data: { success: true, outputPath: '/x.wav' } };
    expect(annotateCoreRenderAnswers(okReply, 'c')).toBe(okReply);
    const other: BridgeResult<Reply> = { ok: true, data: { success: false, errorCode: 'RENDER_FAILED', errorMessage: 'Not enough disk space to render: 1 bytes needed, 0 free' } };
    expect(annotateCoreRenderAnswers(other, 'c')).toBe(other);
  });
});
