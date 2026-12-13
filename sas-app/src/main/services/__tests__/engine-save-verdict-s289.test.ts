/**
 * @jest-environment node
 *
 * S-289 — the one verdict on a `project.save` reply. The engine reports a failed save as a RESULT
 * `{ success: false }` (IPCServer.cpp project.save), so the bridge's `ok` stays true; reading `ok`
 * alone made a manual Save say "saved" while nothing was written. The shapes: today's engine
 * (`success: false`, no code), the S-265 shapes (SAVE_WRITE_FAILED / SAVE_NOTHING_TO_SAVE, with the
 * engine's words), a newer code, and no reply at all. (sas-engine's captured replies replace the
 * hand-written S-265 shapes when its re-gate produces them.)
 */
import {
  SAVE_NO_REPLY,
  SAVE_NOTHING_TO_SAVE,
  SAVE_WRITE_FAILED,
  describeEngineSave,
  engineSaveDocumentWarning,
  engineSaveVerdict,
} from '../engine-save-verdict';

describe('engineSaveVerdict', () => {
  it("a saved file → ok (today's reply with timings)", () => {
    expect(engineSaveVerdict({ ok: true, data: { success: true, flushMs: 12, xmlMs: 3, writeMs: 4, pluginsFlushed: 7 } })).toEqual({ ok: true });
  });

  it("today's engine: success:false with NO code → a write failure (the safe reading)", () => {
    const v = engineSaveVerdict({ ok: true, data: { success: false } });
    expect(v).toEqual({ ok: false, errorCode: SAVE_WRITE_FAILED, message: expect.stringMatching(/could not be written.*previous file is intact/) });
  });

  it("S-265: SAVE_WRITE_FAILED keeps the engine's own words", () => {
    expect(engineSaveVerdict({ ok: true, data: { success: false, errorCode: 'SAVE_WRITE_FAILED', error: 'Permission denied: /Volumes/RO/x.sasproj' } })).toEqual({
      ok: false,
      errorCode: SAVE_WRITE_FAILED,
      message: 'Permission denied: /Volumes/RO/x.sasproj',
    });
  });

  it('S-265: SAVE_NOTHING_TO_SAVE (an untitled project with no path)', () => {
    expect(engineSaveVerdict({ ok: true, data: { success: false, errorCode: 'SAVE_NOTHING_TO_SAVE' } })).toEqual({
      ok: false,
      errorCode: SAVE_NOTHING_TO_SAVE,
      message: 'the project has no file yet',
    });
  });

  it('a newer, unknown code passes through (never read as success)', () => {
    expect(engineSaveVerdict({ ok: true, data: { success: false, errorCode: 'SAVE_SOMETHING_NEW' } })).toMatchObject({ ok: false, errorCode: 'SAVE_SOMETHING_NEW' });
  });

  it('no reply (a timeout / a dropped connection) → SAVE_NO_REPLY, with the bridge reason', () => {
    expect(engineSaveVerdict({ ok: false, error: 'Request timeout after 60000ms' })).toEqual({
      ok: false,
      errorCode: SAVE_NO_REPLY,
      message: 'the audio engine did not confirm the save (Request timeout after 60000ms)',
    });
    expect(engineSaveVerdict(null)).toMatchObject({ ok: false, errorCode: SAVE_NO_REPLY });
  });

  it('describeEngineSave + the document warning say what happened and what it means', () => {
    expect(describeEngineSave({ ok: true })).toBe('saved');
    expect(describeEngineSave({ ok: false, errorCode: SAVE_WRITE_FAILED, message: 'disk full' })).toBe('FAILED (SAVE_WRITE_FAILED): disk full');
    expect(engineSaveDocumentWarning(SAVE_WRITE_FAILED)).toMatch(/read-only folder or full disk\).*reopening this project here may bring back older instrument and effect settings.*your saved document has the current ones/);
    expect(engineSaveDocumentWarning(SAVE_NO_REPLY)).toMatch(/the audio engine did not confirm it/);
  });
});
