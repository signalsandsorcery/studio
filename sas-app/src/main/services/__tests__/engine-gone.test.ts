import { onSharedEngineEvent, type EngineEvent } from '../../../audio-engine/engine-client';
import * as store from '../core-recording-store';
import { recordingCutNotice } from '../recording-cut-notice';
import { enginesEnded, tellEngineGone } from '../engine-gone';

describe('the audio engine is gone', () => {
  const told: EngineEvent[] = [];
  let off: () => void;
  beforeEach(() => { store._resetCoreRecordingStoreForTesting(); told.length = 0; off = onSharedEngineEvent((event) => told.push(event)); jest.spyOn(console, 'log').mockImplementation(() => undefined); });
  afterEach(() => { off(); jest.restoreAllMocks(); });

  it('says that nothing plays, and says nothing of a recording when there was none', async () => {
    const before = enginesEnded();
    tellEngineGone();
    expect(told).toEqual([{ eventName: 'allDecksStopped', params: {} }]);
    expect(enginesEnded()).toBe(before + 1);
    expect(await store.waitedForSong()).toBe(false);
  });

  it('ends a take whose start was still unanswered: the project can change, and its Stop waits for the song', async () => {
    void store.startStoreTake('core:/a.sasproject', 'mic', {}).catch(() => undefined);
    expect(store.reserveRecordingQuit()).toBeUndefined();
    tellEngineGone();
    const cut = told.find(({ eventName }) => eventName === 'projectNotice')!;
    expect(recordingCutNotice(cut)).toMatchObject({ title: 'Recording stopped', message: expect.stringContaining('"Recorded takes"') });

    let over = false;
    const wait = store.waitedForSong().then((waited) => { over = true; return waited; });
    await Promise.resolve();
    expect(over).toBe(false);
    store.songIsBack();
    expect(await wait).toBe(true);
    await new Promise((next) => setTimeout(next, 20));
    expect(store.recordingControl.read()).toEqual({ phase: 'idle' });
    store.reserveRecordingQuit()!();
    store.reserveRecordingProjectChange()!();
  });
});
