import { _setCoreAppDataClientForTests, type CoreAppDataClient } from '../core-app-data';
import { coreAssetKinds } from '../core-mix-assets';
import type { CoreProjectModel } from '../core-document';

const ref = (n: number): string => `data/${String(n).repeat(64)}.json`;
const MARK = '@signalsandsorcery/mix-assets/mixAsset';
const project = (marks: Record<string, unknown>): CoreProjectModel =>
  ({ decks: [{ id: 'loop-a', scenes: [{ id: 's', tracks: Object.entries(marks).map(([id, mark]) => ({ id, data: mark ? { [MARK]: mark } : {} })) }] }] }) as unknown as CoreProjectModel;

describe('the hits, risers and shots of a project', () => {
  const dataGet = jest.fn();
  beforeEach(() => {
    dataGet.mockReset();
    _setCoreAppDataClientForTests({ dataGet } as unknown as CoreAppDataClient);
  });
  afterEach(() => _setCoreAppDataClientForTests(null));

  it('are the tracks the Mix Assets panel marked, each mark read once', async () => {
    dataGet.mockResolvedValue({ ok: true, data: { values: { [ref(1)]: { version: 1, kind: 'hit' }, [ref(2)]: { version: 1, kind: 'pad' } }, missing: [] } });
    const p = project({ boom: { ref: ref(1) }, odd: { ref: ref(2) }, kick: null });
    expect([...(await coreAssetKinds(p))]).toEqual([['boom', 'hit']]);
    expect([...(await coreAssetKinds(p))]).toEqual([['boom', 'hit']]);
    expect(dataGet.mock.calls).toEqual([[[ref(1), ref(2)]]]);
  });

  it('are asked for again when a read failed, and not at all in a project without any', async () => {
    dataGet.mockResolvedValueOnce({ ok: false, error: 'busy', errorCode: 'ENGINE_BUSY' });
    dataGet.mockResolvedValueOnce({ ok: true, data: { values: { [ref(3)]: { kind: 'riser' } }, missing: [] } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const p = project({ up: { ref: ref(3) } });
    expect((await coreAssetKinds(p)).size).toBe(0);
    expect((await coreAssetKinds(p)).get('up')).toBe('riser');
    warn.mockRestore();
    await coreAssetKinds(project({ kick: null }));
    expect(dataGet).toHaveBeenCalledTimes(2);
  });
});
