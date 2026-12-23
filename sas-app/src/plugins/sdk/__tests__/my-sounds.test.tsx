/**
 * My sounds in the track drawer: "Save sound as…" and the saved sounds above the scenes of the Import tab, on a host
 * that keeps its presets as the app does (one per name, a taken name refused at a rename).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { TrackRow, mySoundsPort, type DrawerTab, type PluginHost, type SDKTrackRowProps } from '@signalsandsorcery/plugin-sdk';

type Preset = { id: string; name: string; category: string | null; isBuiltIn: boolean; data: Record<string, unknown> };

const preset = (name: string, descriptor: unknown = `/s/${name}.wav`): Preset =>
  ({ id: `id-${name}`, name, category: 'Sounds', isBuiltIn: false, data: { descriptor } });

function setup(saved: Preset[], over: Record<string, unknown> = {}, tab: DrawerTab = 'import', port = true) {
  let kept = [...saved];
  const calls: string[] = [];
  const apply = jest.fn(async (_descriptor: unknown, _label: string) => {});
  const host = {
    getTrackExternalFx: async () => [],
    getAvailableFx: async () => [],
    getTrackSound: async () => ({ kind: 'sample', samplePath: '/s/now.wav', label: 'Now' }),
    listImportableTracks: async () => [
      { sceneId: 's1', sceneName: 'Verse', tracks: [{ trackId: 'a', dbId: 'da', name: 'Kick', importable: true }, { trackId: 'b', dbId: 'db', name: 'Warm bass', importable: true }] },
      { sceneId: 's2', sceneName: 'Chorus', tracks: [{ trackId: 'c', dbId: 'dc', name: 'Hat', importable: true }] },
    ],
    getPluginPresets: async (category?: string) => kept.filter((p) => p.category === category).sort((a, b) => a.name.localeCompare(b.name)),
    savePluginPreset: async ({ name, category, data }: { name: string; category: string; data: Record<string, unknown> }) => {
      calls.push(`save ${name}`);
      const p = { ...preset(name), category, data };
      kept = [...kept.filter((k) => k.name !== name), p];
      return p;
    },
    renamePluginPreset: async (id: string, name: string) => {
      if (kept.some((k) => k.name === name)) throw new Error(`"${name}" is already the name of another preset.`);
      calls.push(`rename ${id} ${name}`);
      kept = kept.map((k) => (k.id === id ? { ...k, name } : k));
      return kept.find((k) => k.id === id);
    },
    deletePluginPreset: async (id: string) => { calls.push(`delete ${id}`); kept = kept.filter((k) => k.id !== id); },
    showToast: jest.fn(),
    ...over,
  } as unknown as PluginHost;
  const props = {
    track: { id: 't1', name: 'Kick', role: 'kick', dbId: 'd1' },
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    drawerOpen: true, drawerTab: tab, isGenerating: false, hasMidi: true,
    onDelete: jest.fn(), onMuteToggle: jest.fn(), onSoloToggle: jest.fn(), onVolumeChange: jest.fn(), onPanChange: jest.fn(),
    externalFxHost: host, onRestoreSound: jest.fn(), onImportPick: jest.fn(),
    soundHistory: [{ label: 'Now', descriptor: '/s/now.wav' }], soundHistoryCursor: 0,
    ...(port ? { mySounds: mySoundsPort(host, 'd1', (s) => (s.kind === 'sample' ? s.samplePath : null), apply) } : {}),
  } as unknown as SDKTrackRowProps;
  const view = render(<TrackRow {...props} />);
  return { host, calls, apply, view, kept: () => kept, toast: (host as unknown as { showToast: jest.Mock }).showToast };
}

const names = (): (string | null)[] => screen.queryAllByTestId('sdk-my-sound-apply').map((b) => b.textContent);
const key = (el: HTMLElement, k: string): boolean => fireEvent.keyDown(el, { key: k });
const type = (testId: string, text: string): HTMLElement => {
  const field = screen.getByTestId(testId);
  fireEvent.change(field, { target: { value: text } });
  return field;
};

describe('Save sound as…', () => {
  it('Enter saves the track\'s sound under the name, and it is listed', async () => {
    const t = setup([preset('Boom')]);
    await waitFor(() => expect(names()).toEqual(['Boom']));
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    const field = screen.getByTestId('sdk-save-sound-name');
    expect(document.activeElement).toBe(field);
    expect((field as HTMLInputElement).value).toBe('Now');
    key(type('sdk-save-sound-name', '  Air kick '), 'Enter');
    await waitFor(() => expect(names()).toEqual(['Air kick', 'Boom']));
    expect(t.kept().find((p) => p.name === 'Air kick')).toMatchObject({ category: 'Sounds', data: { descriptor: '/s/now.wav' } });
    expect(t.toast).toHaveBeenCalledWith('success', 'Sound saved', 'Air kick');
    // The keyboard is back where it was.
    expect(document.activeElement).toBe(screen.getByTestId('sdk-save-sound'));
  });

  it('a taken name asks first; nothing is replaced before the answer', async () => {
    const t = setup([preset('Boom')], {}, 'history');
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    key(type('sdk-save-sound-name', 'Boom'), 'Enter');
    await screen.findByTestId('sdk-save-sound-taken');
    expect(t.calls).toEqual([]);
    // Another name takes the question away.
    type('sdk-save-sound-name', 'Boom 2');
    expect(screen.queryByTestId('sdk-save-sound-taken')).toBeNull();
    key(type('sdk-save-sound-name', 'Boom'), 'Enter');
    fireEvent.click(await screen.findByTestId('sdk-save-sound-replace'));
    await waitFor(() => expect(t.calls).toEqual(['save Boom']));
    expect(t.kept()[0].data.descriptor).toBe('/s/now.wav');
  });

  it('a second Enter on the question replaces; Escape leaves without saving', async () => {
    const t = setup([preset('Boom')], {}, 'history');
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    const field = type('sdk-save-sound-name', 'Boom');
    key(field, 'Escape');
    expect(screen.queryByTestId('sdk-save-sound-form')).toBeNull();
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    key(type('sdk-save-sound-name', 'Boom'), 'Enter');
    await screen.findByTestId('sdk-save-sound-taken');
    expect(t.calls).toEqual([]);
    key(screen.getByTestId('sdk-save-sound-name'), 'Enter');
    await waitFor(() => expect(t.calls).toEqual(['save Boom']));
  });

  it('keeps its keys from the app\'s shortcuts, and an empty name does nothing', () => {
    const t = setup([], {}, 'history');
    const app = jest.fn();
    document.addEventListener('keydown', app);
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    key(type('sdk-save-sound-name', '   '), 'Enter');
    document.removeEventListener('keydown', app);
    expect(app).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
    expect((screen.getByTestId('sdk-save-sound-ok') as HTMLButtonElement).disabled).toBe(true);
  });

  it('says why nothing was saved, and keeps the name', async () => {
    setup([], { savePluginPreset: async () => { throw new Error('Not enough disk space to save this preset.'); } }, 'history');
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    key(type('sdk-save-sound-name', 'Air'), 'Enter');
    expect((await screen.findByTestId('sdk-save-sound-error')).textContent).toContain('Not enough disk space');
    expect((screen.getByTestId('sdk-save-sound-name') as HTMLInputElement).value).toBe('Air');
  });

  it('a track without a sound says so', async () => {
    const t = setup([], { getTrackSound: async () => null }, 'history');
    fireEvent.click(screen.getByTestId('sdk-save-sound'));
    key(type('sdk-save-sound-name', 'Air'), 'Enter');
    expect((await screen.findByTestId('sdk-save-sound-error')).textContent).toContain('no sound to save');
    expect(t.calls).toEqual([]);
  });
});

describe('My sounds in the Import tab', () => {
  it('stands above the scenes; a click applies the sound under its name', async () => {
    const t = setup([preset('Boom'), preset('Air')]);
    await waitFor(() => expect(names()).toEqual(['Air', 'Boom']));
    const mine = screen.getByTestId('sdk-my-sounds');
    expect(mine.compareDocumentPosition(await screen.findByTestId('sdk-drawer-import-scene-list')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getAllByTestId('sdk-my-sound-apply')[1]);
    await waitFor(() => expect(t.apply).toHaveBeenCalledWith('/s/Boom.wav', 'Boom'));
  });

  it('one search field for my sounds, scenes and tracks', async () => {
    setup([preset('Boom'), preset('Warm pad')]);
    await waitFor(() => expect(names()).toHaveLength(2));
    await screen.findByTestId('sdk-drawer-import-scene-list');
    const scenes = (): string[] => screen.queryAllByTestId('sdk-drawer-import-scene').map((s) => s.textContent ?? '');
    type('sdk-sound-search', 'WARM');
    expect(names()).toEqual(['Warm pad']);
    expect(scenes()).toEqual(['Verse1 →']);
    type('sdk-sound-search', 'verse');
    expect(screen.getByTestId('sdk-my-sounds-empty').textContent).toContain('No saved sound has that name.');
    expect(scenes()).toEqual(['Verse2 →']);
    type('sdk-sound-search', 'zzz');
    expect(screen.getByTestId('sdk-drawer-import-empty').textContent).toContain('No scene or track has that name.');
    type('sdk-sound-search', '');
    expect(names()).toHaveLength(2);
    expect(scenes()).toHaveLength(2);
  });

  it('a right click offers Rename; a taken name is refused and said', async () => {
    const t = setup([preset('Boom'), preset('Air')]);
    await waitFor(() => expect(names()).toEqual(['Air', 'Boom']));
    fireEvent.contextMenu(screen.getAllByTestId('sdk-my-sound')[1]);
    fireEvent.click(screen.getByTestId('sdk-my-sound-menu-rename'));
    expect((screen.getByTestId('sdk-my-sound-rename-name') as HTMLInputElement).value).toBe('Boom');
    key(type('sdk-my-sound-rename-name', 'Air'), 'Enter');
    await waitFor(() => expect(t.toast).toHaveBeenCalledWith('error', 'The sound was not renamed', '"Air" is already the name of another preset.'));
    key(type('sdk-my-sound-rename-name', 'Zap'), 'Enter');
    await waitFor(() => expect(names()).toEqual(['Air', 'Zap']));
    expect(t.calls).toEqual(['rename id-Boom Zap']);
  });

  it('Delete asks first', async () => {
    const t = setup([preset('Boom')]);
    await waitFor(() => expect(names()).toEqual(['Boom']));
    fireEvent.click(screen.getByTestId('sdk-my-sound-more'));
    fireEvent.click(screen.getByTestId('sdk-my-sound-menu-delete'));
    expect(t.calls).toEqual([]);
    fireEvent.click(screen.getByTestId('sdk-my-sound-delete-cancel'));
    expect(t.calls).toEqual([]);
    fireEvent.click(screen.getByTestId('sdk-my-sound-more'));
    fireEvent.click(screen.getByTestId('sdk-my-sound-menu-delete'));
    fireEvent.click(screen.getByTestId('sdk-my-sound-delete-ok'));
    await waitFor(() => expect(names()).toEqual([]));
    expect(t.calls).toEqual(['delete id-Boom']);
    expect(screen.getByTestId('sdk-my-sounds-empty').textContent).toContain('Nothing saved yet');
  });

  it('a sound that can\'t be applied says why, and which instrument it needs', async () => {
    const t = setup([{ ...preset('Lead'), data: { descriptor: { state: 'x' }, instrument: 'Diva' } }]);
    t.apply.mockRejectedValueOnce(new Error('This preset was recorded for a different instrument.'));
    fireEvent.click(await screen.findByTestId('sdk-my-sound-apply'));
    await waitFor(() => expect(t.toast).toHaveBeenCalledWith('error', 'The sound was not applied',
      'This preset was recorded for a different instrument. This sound belongs to Diva.'));
  });

  it('presets that hold no sound are not listed; a list that can\'t be read says so', async () => {
    const t = setup([preset('Boom'), { ...preset('Odd'), data: { other: 1 } }]);
    await waitFor(() => expect(names()).toEqual(['Boom']));
    t.view.unmount();
    setup([], { getPluginPresets: async () => { throw new Error('The saved presets could not be read'); } });
    expect((await screen.findByTestId('sdk-my-sounds-error')).textContent).toContain('could not be read');
  });
});

describe('where there are none', () => {
  it.each<[string, Record<string, unknown>, boolean]>([
    ['a host that keeps no presets (Web)', { renamePluginPreset: undefined }, true],
    ['a panel that gives no sounds', {}, false],
  ])('%s: no button, no list, no search field; Import is as before', async (_what, over, port) => {
    setup([preset('Boom')], over, 'import', port);
    await act(async () => {});
    for (const id of ['sdk-save-sound', 'sdk-my-sounds', 'sdk-sound-search']) expect(screen.queryByTestId(id)).toBeNull();
    expect(within(await screen.findByTestId('sdk-drawer-import-scene-list')).getAllByRole('button')).toHaveLength(2);
  });

  it('not on the FX tab', () => {
    setup([], {}, 'fx');
    expect(screen.queryByTestId('sdk-save-sound')).toBeNull();
  });
});
