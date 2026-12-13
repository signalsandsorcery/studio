/**
 * Tests for audio-track.types.ts utility functions
 */

import { createAudioTrack, type AudioTrack } from '../audio-track.types';

describe('createAudioTrack', () => {
  it('should create an audio track with the given description and color', () => {
    const track = createAudioTrack('ambient texture', '#FF5500');

    expect(track.description).toBe('ambient texture');
    expect(track.ui.color).toBe('#FF5500');
  });

  it('should generate a valid UUID for the id', () => {
    const track = createAudioTrack('test', '#000000');

    // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    expect(track.id).toMatch(uuidRegex);
  });

  it('should generate unique IDs for different tracks', () => {
    const track1 = createAudioTrack('track 1', '#FF0000');
    const track2 = createAudioTrack('track 2', '#00FF00');
    const track3 = createAudioTrack('track 3', '#0000FF');

    const ids = [track1.id, track2.id, track3.id];
    const uniqueIds = new Set(ids);

    expect(uniqueIds.size).toBe(3);
  });

  it('should set default UI state correctly', () => {
    const track = createAudioTrack('test', '#123456');

    expect(track.ui.muted).toBe(false);
    expect(track.ui.soloed).toBe(false);
    expect(track.ui.volume).toBe(0.75);
    expect(track.ui.generating).toBe(false);
    expect(track.ui.error).toBeUndefined();
  });

  it('should set createdAt and updatedAt timestamps', () => {
    const before = new Date();
    const track = createAudioTrack('test', '#000000');
    const after = new Date();

    expect(track.createdAt).toBeDefined();
    expect(track.updatedAt).toBeDefined();

    // Timestamps should be between before and after
    expect(track.createdAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(track.createdAt!.getTime()).toBeLessThanOrEqual(after.getTime());
    expect(track.updatedAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(track.updatedAt!.getTime()).toBeLessThanOrEqual(after.getTime());
  });

  it('should not set optional fields by default', () => {
    const track = createAudioTrack('test', '#000000');

    expect(track.sceneId).toBeUndefined();
    expect(track.parentFolderGuid).toBeUndefined();
    expect(track.engineTrack).toBeUndefined();
    expect(track.audioFile).toBeUndefined();
  });

  it('should handle empty description', () => {
    const track = createAudioTrack('', '#FF0000');
    expect(track.description).toBe('');
  });

  it('should handle various color formats', () => {
    // Hex colors
    expect(createAudioTrack('test', '#FF0000').ui.color).toBe('#FF0000');
    expect(createAudioTrack('test', '#ff0000').ui.color).toBe('#ff0000');

    // Short hex
    expect(createAudioTrack('test', '#F00').ui.color).toBe('#F00');

    // RGB (if supported)
    expect(createAudioTrack('test', 'rgb(255,0,0)').ui.color).toBe('rgb(255,0,0)');
  });

  it('should return a properly typed AudioTrack object', () => {
    const track: AudioTrack = createAudioTrack('typed test', '#AABBCC');

    // TypeScript compilation ensures this, but runtime check too
    expect(typeof track.id).toBe('string');
    expect(typeof track.description).toBe('string');
    expect(typeof track.ui).toBe('object');
    expect(typeof track.ui.color).toBe('string');
    expect(typeof track.ui.muted).toBe('boolean');
    expect(typeof track.ui.soloed).toBe('boolean');
    expect(typeof track.ui.volume).toBe('number');
    expect(typeof track.ui.generating).toBe('boolean');
  });
});
