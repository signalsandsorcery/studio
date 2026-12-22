import { describe, it, expect, afterEach } from '@jest/globals';
import {
  getBrowserAudioEngineStatus,
  getBrowserConnectionStatus,
  isBrowserAudioActive,
  isBrowserAudioEngineStatus,
  isBrowserConnectionStatus,
  subscribeBrowserConnectionStatus,
  subscribeBrowserSurgeStatus,
} from '../browserConnectionStatus';
import { isWebSamplePackStatus } from '../browserSamplePackCache';

describe('browserConnectionStatus & pack status type guards', () => {
  const origBrowserAudio = (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;

  afterEach(() => {
    if (origBrowserAudio === undefined) {
      delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    } else {
      (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = origBrowserAudio;
    }
  });

  it('detects browser audio presence via isBrowserAudioActive()', () => {
    delete (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__;
    expect(isBrowserAudioActive()).toBe(false);

    (window as unknown as { __SAS_BROWSER_AUDIO__?: unknown }).__SAS_BROWSER_AUDIO__ = {};
    expect(isBrowserAudioActive()).toBe(true);
  });

  it('validates BrowserConnectionStatus and BrowserAudioEngineStatus', () => {
    expect(isBrowserConnectionStatus(getBrowserConnectionStatus())).toBe(true);
    expect(isBrowserConnectionStatus(null)).toBe(false);
    expect(isBrowserConnectionStatus({ bridge: 'bogus', mcp: 'connected', api: 'connected', engine: 'connected', mode: 'web-audio' })).toBe(false);

    expect(isBrowserAudioEngineStatus(getBrowserAudioEngineStatus())).toBe(true);
    expect(isBrowserAudioEngineStatus({ installed: true, running: false, status: 'stopped', version: '1' })).toBe(true);
    expect(isBrowserAudioEngineStatus({ installed: true, running: true, status: 'bogus', version: '1' })).toBe(false);
  });

  it('validates WebSamplePackStatus shapes cleanly', () => {
    expect(isWebSamplePackStatus({ cached: false, location: 'none' })).toBe(true);
    expect(isWebSamplePackStatus({ cached: true, location: 'opfs', byteSize: 4096 })).toBe(true);
    expect(isWebSamplePackStatus({ cached: true, location: 'disk', byteSize: 10 })).toBe(false);
    expect(isWebSamplePackStatus({ cached: true, location: 'memory', byteSize: -1 })).toBe(false);
    expect(isWebSamplePackStatus(null)).toBe(false);
  });

  it('emits connection & surge statuses via microtask subscribers', async () => {
    let connStatus: unknown = null;
    let surgeStatus: unknown = null;
    subscribeBrowserConnectionStatus((s) => {
      connStatus = s;
    });
    subscribeBrowserSurgeStatus((s) => {
      surgeStatus = s;
    });
    await Promise.resolve();
    expect(isBrowserConnectionStatus(connStatus)).toBe(true);
    expect(surgeStatus).toEqual(expect.objectContaining({ installed: true, loadable: true }));
  });
});
