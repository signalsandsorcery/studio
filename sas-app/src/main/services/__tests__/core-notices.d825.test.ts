/**
 * D-825 (real audio on Linux) and D-846: the words for the engine's audio notices on the cpal device path.
 *
 * - `deviceRefused` / `deviceLost` keep macOS's words by default and give Linux's advice when the session passes
 *   `linux`; a backend's own refusal (`reason: "backend"`) reads as the audio system's.
 * - `deviceDegraded` (an output that keeps no clock: a file or null sink) and `memlockLow` (a memory-lock limit under
 *   the wire budget) are engine notices with their own banners; a limit under a megabyte reads in KB.
 * - A refused `zoneOverBudget` that carries `howToRaise` says how to raise the limit; without it, the macOS words.
 */
import { describe, expect, it, jest } from '@jest/globals';
import {
  applyPlaybackNotice,
  engineNoticeBanner,
  engineNoticeKey,
  isEngineNotice,
  ENGINE_NOTICE_KINDS,
  LINUX_INSTALLED_LIMITS,
} from '../core-playback-notices';
import type { CoreProjectNotice } from '../core-project-state';

const HOW = 'raise the memory-lock limit for the engine: `ulimit -l unlimited` in its shell';

describe('D-825: the audio notices of the cpal device path', () => {
  it('words a refused output for macOS by default and for Linux when asked', () => {
    const n: CoreProjectNotice = { kind: 'deviceRefused', device: 'alsa:hw:CARD=PCH,DEV=0', reason: 'backend', why: 'x', fallback: 'dummy' };
    const mac = engineNoticeBanner(n)?.message ?? '';
    const linux = engineNoticeBanner(n, 'linux')?.message ?? '';
    expect(mac).toContain('macOS Sound settings');
    expect(linux).toContain("the audio output \"alsa:hw:CARD=PCH,DEV=0\" (the audio system refused it)");
    expect(linux).toContain("your system's Sound settings");
    expect(linux).not.toContain('macOS');
    expect(engineNoticeBanner({ ...n, reason: 'somethingNew' }, 'linux')?.message).toContain('the audio system reported an error');
    expect(engineNoticeBanner({ ...n, reason: 'somethingNew' })?.message).toContain('macOS reported an error');
  });

  it('explains what to do when Linux has no output or loses one', () => {
    const refused = engineNoticeBanner({ kind: 'deviceRefused', reason: 'noDevice' }, 'linux');
    expect(refused?.message).toContain('no audio output was found');
    expect(refused?.message).toContain('Sound settings');
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const lost = engineNoticeBanner({ kind: 'deviceLost', device: 'usb' }, platform)?.message;
      expect(lost).toContain('then pick the output again in Settings → Audio.');
      expect(lost).not.toContain('Quit and reopen');
    }
  });

  it('D-872: words a refused output for Windows (its own Sound settings, never macOS)', () => {
    const n: CoreProjectNotice = { kind: 'deviceRefused', device: 'wasapi:{x}', reason: 'sharedWithAnotherClient', why: 'x', fallback: 'dummy' };
    const win = engineNoticeBanner(n, 'win32')?.message ?? '';
    expect(win).toContain('another app is using it');
    expect(win).toContain('Windows Sound settings');
    expect(win).not.toContain('macOS');
    expect(win).not.toContain('Audio MIDI Setup');
    expect(engineNoticeBanner({ ...n, reason: 'somethingNew' }, 'win32')?.message).toContain('Windows reported an error');
  });

  it('tells a chosen output that is not connected as a warning with sound, keeping the choice (fallback: default)', () => {
    const n: CoreProjectNotice = { kind: 'deviceRefused', device: 'alsa:hw:CARD=USB,DEV=0', reason: 'noSuchDevice', why: 'x', fallback: 'default' };
    const b = engineNoticeBanner(n, 'linux');
    expect(b?.severity).toBe('warning');
    expect(b?.title).toBe('Chosen audio output not connected');
    expect(b?.message).toMatch(/^The audio output "alsa:hw:CARD=USB,DEV=0" isn't connected, so .* plays on the default audio output\. Your choice is kept/);
    expect(b?.message).not.toContain('silently');
    expect(engineNoticeBanner({ ...n, fallback: 'dummy' })?.severity).toBe('error');
  });

  it('tells an output that keeps no clock, once per device', () => {
    const n: CoreProjectNotice = { kind: 'deviceDegraded', device: 'default', why: 'the device keeps no clock' };
    expect(isEngineNotice(n)).toBe(true);
    expect(ENGINE_NOTICE_KINDS.has('deviceDegraded')).toBe(true);
    const b = engineNoticeBanner(n);
    expect(b?.severity).toBe('warning');
    expect(b?.title).toBe('Audio output keeps no clock');
    expect(b?.message).toMatch(/^The default audio output took audio faster than real time/);
    expect(engineNoticeKey(n)).toBe('deviceDegraded:default');
  });

  it('tells a memory-lock limit under the budget, in KB under a megabyte, with how to raise it', () => {
    const n: CoreProjectNotice = { kind: 'memlockLow', limitBytes: 65_536, wireBudget: 1 << 30, why: 'x', howToRaise: HOW };
    expect(isEngineNotice(n)).toBe(true);
    const b = engineNoticeBanner(n);
    expect(b?.title).toBe('Some samples may be silent');
    expect(b?.message).toContain('may lock only 64 KB of memory for samples (it wants 1024 MB)');
    expect(b?.message).toContain(`To fix it, ${HOW}, then quit and reopen`);
    expect(engineNoticeBanner({ ...n, howToRaise: undefined })?.message).not.toContain('To fix it');
  });

  it('gives a Linux memory-lock remedy even when the engine omits one', () => {
    const n: CoreProjectNotice = { kind: 'memlockLow', limitBytes: 65_536, wireBudget: 1 << 30 };
    const fs = jest.requireActual<typeof import('fs')>('fs');
    const existsSync = fs.existsSync;
    const probe = jest.spyOn(fs, 'existsSync').mockImplementation((path) =>
      path !== LINUX_INSTALLED_LIMITS && existsSync(path)
    );
    try {
      expect(engineNoticeBanner(n, 'linux')?.message).toContain('Ask your system administrator to raise the memory-lock limit');
    } finally {
      probe.mockRestore();
    }
  });

  it('uses the Mac memory-pressure title on macOS only', () => {
    const n: CoreProjectNotice = { kind: 'memoryPressure', demoted: 1 };
    expect(engineNoticeBanner(n, 'darwin')?.title).toBe('Your Mac is low on memory');
    expect(engineNoticeBanner(n, 'linux')?.title).toBe('Your system is low on memory');
    expect(engineNoticeBanner(n, 'win32')?.title).toBe('Your system is low on memory');
  });

  it("says how to raise the limit on a refused zoneOverBudget that carries it, and keeps macOS's words otherwise", () => {
    const zones = [{ trackId: 't1', slotId: 's1', sample: 'audio/a.wav', reason: 'refused' }];
    const withHow = applyPlaybackNotice([], { kind: 'zoneOverBudget', reason: 'refused', zones, unwiredBytes: 1, budget: 1 << 30, memlockBytes: 65_536, howToRaise: HOW }, null);
    const msg = withHow?.issues[0]?.banner.message ?? '';
    expect(msg).toContain('the operating system refused the memory to keep its samples ready (its memory-lock limit is 64 KB)');
    expect(msg).toContain(`To play it live, ${HOW}, then quit and reopen`);
    const without = applyPlaybackNotice([], { kind: 'zoneOverBudget', reason: 'refused', zones, unwiredBytes: 1, budget: 1 << 30 }, null);
    expect(without?.issues[0]?.banner.message).toContain('the operating system refused the memory to keep its samples ready');
    const budget = applyPlaybackNotice([], { kind: 'zoneOverBudget', reason: 'budget', zones, unwiredBytes: 1, budget: 512 * 1024 * 1024, howToRaise: HOW }, null);
    expect(budget?.issues[0]?.banner.message).not.toContain('To play');
  });
});
