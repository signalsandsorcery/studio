/**
 * D-878 (Steve: "Turn it on"): store recording is on by default on macOS and Linux; `SAS_STORE_RECORDING=0` opts out
 * (lab runs, jest); Windows is off until its input backend lands (#556) and says why (D-872), in the API and the UI.
 */
import * as fs from 'fs';
import * as path from 'path';
import { recordingRefusalMessage, storeRecordingLab, STORE_RECORDING_ENV } from '../store-recording-lab';
import {
  RECORDING_EXTRAS_MESSAGE,
  RECORDING_NO_PROJECT_MESSAGE,
  RECORDING_PREVIEW_MESSAGE,
  RECORDING_WINDOWS_MESSAGE,
} from '../../../shared/preview/preview-limitations';

const env = (v?: string): NodeJS.ProcessEnv => (v === undefined ? {} : { [STORE_RECORDING_ENV]: v });

describe('the switch (D-878)', () => {
  it.each(['darwin', 'linux'] as NodeJS.Platform[])('%s: on by default and with "1", off only with "0"', (platform) => {
    expect(storeRecordingLab(env(), platform)).toBe(true);
    expect(storeRecordingLab(env('1'), platform)).toBe(true);
    expect(storeRecordingLab(env('true'), platform)).toBe(true);
    expect(storeRecordingLab(env('0'), platform)).toBe(false);
  });

  it('needs no isolated HOME any more (a shipped app records into its own data folder)', () => {
    expect(storeRecordingLab({ [STORE_RECORDING_ENV]: '1' }, 'darwin')).toBe(true);
    expect(storeRecordingLab({}, 'linux')).toBe(true);
  });

  it('win32: off by default (#556), on only with "1"', () => {
    expect(storeRecordingLab(env(), 'win32')).toBe(false);
    expect(storeRecordingLab(env('0'), 'win32')).toBe(false);
    expect(storeRecordingLab(env('1'), 'win32')).toBe(true);
  });
});

describe('the refusal words (D-872: say why)', () => {
  it('Windows says recording comes in a later build', () => {
    expect(recordingRefusalMessage(undefined, env(), 'win32')).toBe(RECORDING_WINDOWS_MESSAGE);
    expect(RECORDING_WINDOWS_MESSAGE).toMatch(/^Recording on Windows is coming in a later build\./);
  });

  it('opted out says the previews\' words, on every platform', () => {
    for (const p of ['darwin', 'linux', 'win32'] as NodeJS.Platform[]) expect(recordingRefusalMessage(undefined, env('0'), p)).toBe(RECORDING_PREVIEW_MESSAGE);
  });

  it('on, a control that is still off says recording itself works', () => {
    expect(recordingRefusalMessage(undefined, env(), 'darwin')).toBe(RECORDING_EXTRAS_MESSAGE);
    expect(recordingRefusalMessage(undefined, env('1'), 'win32')).toBe(RECORDING_EXTRAS_MESSAGE);
    expect(RECORDING_EXTRAS_MESSAGE).toContain('Recording itself works');
    expect(recordingRefusalMessage('input_set_gain', env(), 'linux')).toBe(RECORDING_EXTRAS_MESSAGE);
  });

  it('on, a surface the switch serves is refused only with no project open: it says to open one', () => {
    for (const name of ['recording_start', 'startTrackRecording', 'audioDevice:setInput', 'audioDevice:getInputLevel']) {
      expect(recordingRefusalMessage(name, env(), 'darwin')).toBe(RECORDING_NO_PROJECT_MESSAGE);
      expect(recordingRefusalMessage(name, env(), 'win32')).toBe(RECORDING_WINDOWS_MESSAGE);
      expect(recordingRefusalMessage(name, env('0'), 'darwin')).toBe(RECORDING_PREVIEW_MESSAGE);
    }
  });
});

describe('the preload repeats the rule (it is sandboxed and cannot import it)', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../../../preload/index.ts'), 'utf8');

  it('exposes the same switch and the Windows reason', () => {
    expect(preload).toContain(
      "const storeRecordingOn = storeRecordingEnv === '1' || (storeRecordingEnv !== '0' && process.platform !== 'win32');"
    );
    expect(preload).toContain("contextBridge.exposeInMainWorld('__SAS_STORE_RECORDING_LAB__', storeRecordingOn);");
    expect(preload).toContain(
      "contextBridge.exposeInMainWorld('__SAS_RECORDING_OFF_REASON__', storeRecordingOn ? null : process.platform === 'win32' && storeRecordingEnv !== '0' ? 'windows' : 'opted-out');"
    );
  });

  it('the preload rule agrees with main on every case', () => {
    const preloadRule = (v: string | undefined, platform: NodeJS.Platform): boolean => v === '1' || (v !== '0' && platform !== 'win32');
    for (const p of ['darwin', 'linux', 'win32'] as NodeJS.Platform[]) {
      for (const v of [undefined, '0', '1', 'yes']) expect(preloadRule(v, p)).toBe(storeRecordingLab(env(v), p));
    }
  });
});
