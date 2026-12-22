/**
 * Run only this spec with playwright.electron.config.ts, a scratch HOME,
 * SAS_REQUIRE_ISOLATED_HOME=1, STUDIO_NATIVE_BRIDGE=1 and a disposable
 * STUDIO_BRIDGE_ELECTRON executable. No app build or normal Electron fixture.
 *
 * This checks the real preload, Web shim, and bidirectional Electron IPC.
 * Main-process replies are synthetic. The full authoring suite owns project,
 * render and audio engine behavior.
 */
import { expect, test } from '@playwright/test';
import type { InstanceId } from '@signalsandsorcery/arranger-contract';
import type { ElectronAPI } from '../../src/preload';
import { withNativeBridge } from './fixtures/native-bridge';

type Harness = Window & { __beforeShim?: ElectronAPI; __shimLoaded?: boolean };

test('Studio preload keeps native Save As, undo, Arranger and Freeze IPC after loading the Web shim', async () => {
  test.skip(process.env.STUDIO_NATIVE_BRIDGE !== '1', 'Requires a disposable native bridge runner');
  test.setTimeout(90_000);
  const replies = {
    'project:saveAs': { success: true, documentPath: 'Synthetic copy.sasproject' },
    'undo:undo': { ok: true, canUndo: false, canRedo: true, op: 'track.remove', affectedIds: { trackId: 'lead' } },
    'undo:redo': { ok: true, canUndo: true, canRedo: false, op: 'track.remove', affectedIds: { trackId: 'lead' } },
    'arrangement:getView': { ok: false, error: 'Another project is bound', errorCode: 'PROJECT_MISMATCH' },
    'arrangement:applyOps': { ok: false, error: 'Unknown arrangement', errorCode: 'NO_ARRANGEMENT' },
    'arrangement:seek': { ok: true, data: true },
    'arrangement:play': { ok: true, data: true },
    'arrangement:stop': { ok: true, data: true },
    'freeze:operation-begin': { success: true, operationId: 'freeze-batch' },
    'freeze:scene': { success: true, done: ['lead'], failed: [], skipped: [] },
    'freeze:operation-end': { success: true },
  };
  await withNativeBridge(replies, async electron => {
    const page = await electron.firstWindow({ timeout: 10_000 });
    await page.waitForFunction(() => (window as Harness).__shimLoaded, undefined, { timeout: 10_000 });
    await test.step('sandboxed renderer keeps the preloaded bridge and creates no Web project', async () => {
      expect(await page.evaluate(() => ({
        sameBridge: !!window.electronAPI && (window as Harness).__beforeShim === window.electronAPI,
        webTools: '__SAS_PHASE3__' in window,
        node: 'require' in window || 'process' in window,
        stored: localStorage.length,
      }))).toEqual({ sameBridge: true, webTools: false, node: false, stored: 0 });
    });
    await test.step('Save As and undo return native replies', async () => {
      expect(await page.evaluate(async () => {
        const { binding, undo } = window.electronAPI;
        return [await binding.saveProjectAs('source'), await undo.undo(), await undo.redo()];
      })).toEqual([replies['project:saveAs'], replies['undo:undo'], replies['undo:redo']]);
    });
    await test.step('Arranger preserves refusals, transport and event unsubscribe', async () => {
      const result = await page.evaluate(async () => {
        const { arrangement } = window.electronAPI;
        const stale = await arrangement.getView('stale-project');
        const ops = await arrangement.applyOps('old-arrangement', [
          { op: 'set_instance_label', instanceId: 'intro' as InstanceId, label: 'Open' },
        ], 'Label intro');
        // An invoke reply can beat the separately delivered push. Observe both
        // transitions and prove that a removed listener never hears Stop.
        const events: unknown[] = [];
        const transitions: unknown[] = [];
        const off = arrangement.on('engine:arrangementStateChanged', event => events.push(event));
        const transition = (): Promise<void> => new Promise(resolve => {
          const unsubscribe = arrangement.on('engine:arrangementStateChanged', event => {
            transitions.push(event);
            unsubscribe();
            resolve();
          });
        });
        const seek = await arrangement.seek(2.25);
        const started = transition();
        const play = await arrangement.play(3.5);
        await started;
        off();
        const stopped = transition();
        const stop = await arrangement.stop(true);
        await stopped;
        return { stale, ops, seek, play, stop, events, transitions };
      });
      expect(result).toEqual({
        stale: replies['arrangement:getView'], ops: replies['arrangement:applyOps'],
        seek: replies['arrangement:seek'], play: replies['arrangement:play'], stop: replies['arrangement:stop'],
        events: [{ property: 'playing', value: true }],
        transitions: [{ property: 'playing', value: true }, { property: 'playing', value: false }],
      });
    }, { timeout: 10_000 });
    await test.step('Freeze passes the batch ID and omits it for individual unfreeze', async () => {
      expect(await page.evaluate(async () => {
        const p = window.electronAPI.projectBinding;
        const job = await p.beginFreezeOperation({ label: 'Freeze all', total: 1 });
        if (!job.operationId) throw Error('No operation ID');
        const freeze = await p.freezeScene('verse', false, job.operationId);
        const end = await p.endFreezeOperation(job.operationId);
        const thaw = await p.freezeScene('verse', true);
        return [job, freeze, end, thaw];
      })).toEqual([replies['freeze:operation-begin'], replies['freeze:scene'], replies['freeze:operation-end'], replies['freeze:scene']]);
    });
    expect(await electron.evaluate(() => (globalThis as typeof globalThis & { bridgeCalls: unknown[] }).bridgeCalls)).toStrictEqual([
      ['project:saveAs', 'source'], ['undo:undo'], ['undo:redo'],
      ['arrangement:getView', 'stale-project'],
      ['arrangement:applyOps', 'old-arrangement', [{ op: 'set_instance_label', instanceId: 'intro', label: 'Open' }], 'Label intro'],
      ['arrangement:seek', 2.25], ['arrangement:play', 3.5], ['arrangement:stop', true],
      ['freeze:operation-begin', { label: 'Freeze all', total: 1 }],
      ['freeze:scene', { sceneId: 'verse', unfreeze: false, operationId: 'freeze-batch' }],
      ['freeze:operation-end', 'freeze-batch'],
      ['freeze:scene', { sceneId: 'verse', unfreeze: true }],
    ]);
  });
});
