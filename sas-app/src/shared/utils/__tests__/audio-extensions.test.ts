import { describe, it, expect } from '@jest/globals';
import {
  AUDIO_FILE_EXTENSIONS,
  extractAudioExtension,
  isSupportedAudioExtension,
  normalizeAudioExtension,
} from '../audio-extensions';

describe('audio-extensions shared helpers', () => {
  it('exposes the canonical AUDIO_FILE_EXTENSIONS list', () => {
    expect(AUDIO_FILE_EXTENSIONS).toEqual(['.wav', '.aiff', '.aif', '.mp3', '.flac', '.ogg']);
  });

  it('normalizes and extracts extensions across POSIX and Windows paths', () => {
    expect(normalizeAudioExtension('WAV')).toBe('.wav');
    expect(normalizeAudioExtension(' .FlAc ')).toBe('.flac');
    expect(normalizeAudioExtension('')).toBeNull();
    expect(normalizeAudioExtension(null)).toBeNull();

    expect(extractAudioExtension('/samples/drums/kick.WAV')).toBe('.wav');
    expect(extractAudioExtension('C:\\samples\\bass\\sub.aiff')).toBe('.aiff');
    expect(extractAudioExtension('noext')).toBe('');
  });

  it('checks supported audio extensions safely', () => {
    expect(isSupportedAudioExtension('kick.wav')).toBe(true);
    expect(isSupportedAudioExtension('pad.FLAC')).toBe(true);
    expect(isSupportedAudioExtension('ogg')).toBe(true);
    expect(isSupportedAudioExtension('notes.txt')).toBe(false);
    expect(isSupportedAudioExtension('')).toBe(false);
    expect(isSupportedAudioExtension(undefined)).toBe(false);
  });
});
