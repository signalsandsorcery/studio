import { describe, it, expect } from '@jest/globals';
import { resolveEffectiveAuth } from '../browserModeAuth';
import { BrowserPluginStateStore } from '../browserPluginState';

describe('Drums Add Track browser-mode flow', () => {
  it('treats browser shim mode as authenticated so DrumGeneratorPanel handleAddTrack is unblocked', () => {
    expect(
      resolveEffectiveAuth({
        isE2ETestMode: false,
        isAuthenticated: false,
        electronAPI: { __isBrowserShim: true },
      }),
    ).toBe(true);

    expect(
      resolveEffectiveAuth({
        isE2ETestMode: false,
        isAuthenticated: false,
        electronAPI: { isElectron: true },
      }),
    ).toBe(false);
  });

  it('creates and lists a drum track in BrowserPluginStateStore via createTrack', () => {
    const store = new BrowserPluginStateStore();
    const res = store.invoke(
      '@signalsandsorcery/drum-generator',
      'createTrack',
      [{ name: 'drum-test' }],
      'scene-1',
    );
    expect(res.handled).toBe(true);
    const created = res.result as { id: string; name: string; sceneId: string };
    expect(created.id).toBeTruthy();
    expect(created.name).toBe('drum-test');
    expect(created.sceneId).toBe('scene-1');

    const listed = store.invoke(
      '@signalsandsorcery/drum-generator',
      'getPluginTracks',
      [],
      'scene-1',
    );
    expect(listed.handled).toBe(true);
    expect((listed.result as Array<{ id: string }>).map((t) => t.id)).toContain(created.id);
  });
});
