/** The panels Web lists: which are on, in what order, and that the workstation hears of a change. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { BUILTIN_HANDLERS } from '../../orchestration/handlers';
import { BrowserChangeEvents } from '../browserChangeEvents';
import { BrowserPanels } from '../browserPanels';

const RECORDER = '@signalsandsorcery/recorder';
const DRUMS = '@signalsandsorcery/drum-generator';

describe('Web: the panels', () => {
  const changed = jest.fn<(type: string, id?: string) => void>();
  const open = () => new BrowserPanels('t-', changed);
  beforeEach(() => { localStorage.clear(); changed.mockClear(); jest.restoreAllMocks(); });

  it('are Desktop\'s own, with Animate and the Recorder off until they are turned on', async () => {
    const list = await open().list();
    expect(list.map(({ displayName }) => displayName)).toEqual(['Drums', 'Instruments', 'Synths', 'Bass', 'Ensemble', 'Arpeggiator', 'Pads', 'Loops', 'Animate', 'Recorder']);
    expect(list.filter(({ enabled }) => !enabled).map(({ id }) => id)).toEqual(['@signalsandsorcery/animate', RECORDER]);
    expect(list.every(({ builtIn, version, description }) => builtIn && version && description)).toBe(true);
  });

  it('keep a switch and an order for the next visit, and tell the workstation', async () => {
    expect(await open().setEnabled(RECORDER, true)).toEqual({ success: true });
    expect(await open().setEnabled(DRUMS, false)).toEqual({ success: true });
    expect(await open().reorder([RECORDER, DRUMS])).toEqual({ success: true });
    expect(changed.mock.calls).toEqual([['plugin:enabled', RECORDER], ['plugin:disabled', DRUMS], ['panel:order-changed']]);
    const list = await open().list();
    // A panel the saved order does not name stays, after those it names.
    expect(list.slice(0, 3).map(({ id, enabled }) => [id, enabled])).toEqual([[RECORDER, true], [DRUMS, false], ['@signalsandsorcery/instrument-generator', true]]);
    expect(list).toHaveLength(10);
  });

  it('say nothing back to the person who used the switch: a notice is for somebody else\'s change', async () => {
    const events = new BrowserChangeEvents();
    const toast = jest.fn();
    const heard: string[] = [];
    events.onDomainEvent((event) => {
      heard.push(event.type);
      (BUILTIN_HANDLERS as Record<string, (e: unknown, c: unknown) => void>)[event.type]?.(event, { toast });
    });
    const panels = new BrowserPanels('t-', events.panelsChanged);
    await panels.setEnabled(RECORDER, true);
    await panels.setEnabled(RECORDER, false);
    expect(heard).toEqual(['plugin:enabled', 'plugin:disabled']);
    expect(toast).not.toHaveBeenCalled();
  });

  it('reports synchronous enabled state via isEnabled with defaults and unknown IDs', async () => {
    const panels = open();
    expect(panels.isEnabled(RECORDER)).toBe(false);
    expect(panels.isEnabled(DRUMS)).toBe(true);
    expect(panels.isEnabled('@signalsandsorcery/stems')).toBe(false);
    expect(await panels.setEnabled(RECORDER, true)).toEqual({ success: true });
    expect(panels.isEnabled(RECORDER)).toBe(true);
    expect(await panels.setEnabled(RECORDER, false)).toEqual({ success: true });
    expect(panels.isEnabled(RECORDER)).toBe(false);
  });

  it('refuse what cannot be done or kept, and read a damaged choice as none', async () => {
    expect(await open().setEnabled('@signalsandsorcery/stems', true)).toMatchObject({ success: false, error: expect.stringContaining('no panel') });
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    expect(await open().setEnabled(RECORDER, true)).toMatchObject({ success: false, error: expect.stringMatching(/\w/) });
    expect(changed).not.toHaveBeenCalled();
    jest.restoreAllMocks();
    localStorage.setItem('t-browser-plugin-enabled', '[1');
    localStorage.setItem('t-browser-plugin-order', '{"a":1}');
    expect((await open().list()).map(({ enabled }) => enabled)).toEqual([...Array.from({ length: 8 }, () => true), false, false]);
  });
});
