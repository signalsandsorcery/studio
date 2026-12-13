/**
 * MONITOR-ONLY CONTRACT — the regression guard behind a promise made to the user:
 *
 *   "Freezing, exporting, or exporting to Ableton will never run audio through
 *    SoundID or anything else on the master monitor chain."
 *
 * That promise is TOPOLOGICAL, not a setting. The chain lives inside the
 * engine's audio-device wrapper (`MonitorChainDevice`), i.e. downstream
 * of the audio-device sum, while every export path is an OFFLINE render
 * (`SceneRenderer::renderSceneToFile` → `Renderer::renderToFile`) that builds
 * its own node graph and writes to a file without ever opening the device.
 *
 * The promise therefore holds exactly as long as two things stay true:
 *   1. No render-path translation unit ever reaches the monitor chain.
 *   2. The legacy engine's own master plugin list stays disabled for renders
 *      (`RenderOptions::useMasterPlugins == false`).
 *
 * Both are cheap to assert and catastrophic to lose silently, so they are
 * asserted here rather than left to code review. If this suite fails, someone
 * has made rendered audio depend on monitoring state — stop and reconsider
 * before "fixing" the test.
 *
 * Skips cleanly when the sibling engine repo is not checked out (the app is
 * testable on its own).
 */

import * as fs from 'fs';
import * as path from 'path';

const ENGINE_SRC = path.resolve(__dirname, '../../../../sas-audio-engine/src');
const engineAvailable = fs.existsSync(ENGINE_SRC);

const read = (relativePath: string): string =>
  fs.readFileSync(path.join(ENGINE_SRC, relativePath), 'utf8');

/**
 * Files that produce rendered/exported audio. None of them may reach the
 * monitor chain — directly or transitively through an include.
 */
const RENDER_PATH_FILES = ['SceneRenderer.cpp', 'SceneRenderer.h'];

/**
 * The only places allowed to mention the chain: it is constructed in main(),
 * driven by the device wrapper, and exposed over RPC. Note the ABSENCE of any
 * renderer, exporter, deck or scene file.
 */
const ALLOWED_REFERENCES = [
  'main.cpp',
  'MasterMonitorChain.h',
  'MasterMonitorChain.cpp',
  'MonitorChainDevice.h',
  'MonitorChainDevice.cpp',
  'IPCServer.h',
  'IPCServer_MasterMonitorMethods.cpp',
];

const describeIfEngine = engineAvailable ? describe : describe.skip;

describeIfEngine('master monitor — render isolation contract', () => {
  test('no render-path source reaches the monitor chain', () => {
    for (const file of RENDER_PATH_FILES) {
      const source = read(file);
      expect(source).not.toContain('MasterMonitorChain');
      expect(source).not.toContain('MonitorChainDevice');
    }
  });

  test('The legacy engine master plugins stay disabled for renders', () => {
    // Even though we do NOT use the legacy engine's master plugin list, flipping this
    // default would start printing master FX into every bounce.
    expect(read('SceneRenderer.h')).toContain('bool useMasterPlugins = false;');
  });

  test('the chain is referenced only from main, the device wrapper and the RPC layer', () => {
    const offenders = fs
      .readdirSync(ENGINE_SRC)
      .filter((entry: string) => entry.endsWith('.cpp') || entry.endsWith('.h'))
      .filter((entry: string) => !ALLOWED_REFERENCES.includes(entry))
      .filter((entry: string) => {
        const source = fs.readFileSync(path.join(ENGINE_SRC, entry), 'utf8');
        return source.includes('MasterMonitorChain');
      });

    expect(offenders).toEqual([]);
  });

  test('the chain processes the device buffer, never a render buffer', () => {
    // `processBlock` is called from exactly two places, both post-sum device
    // callbacks: the real-device wrapper and the DummyAudioDevice hook that
    // stands in for it headlessly.
    const callers = fs
      .readdirSync(ENGINE_SRC)
      .filter((entry: string) => entry.endsWith('.cpp'))
      .filter((entry: string) => {
        const source = fs.readFileSync(path.join(ENGINE_SRC, entry), 'utf8');
        // `.` in the device wrapper (holds a reference), `->` in main (a pointer).
        return /(masterMonitorChain|m_chain|monitorChain)\s*(->|\.)\s*processBlock/.test(source);
      })
      .sort();

    expect(callers).toEqual(['MonitorChainDevice.cpp', 'main.cpp']);
  });
});

describe('master monitor — app-side export paths', () => {
  test('every export path renders offline via scene.renderOnly', () => {
    // The app-side half of the same guarantee: freeze, stems and Ableton
    // export must all bounce to a file rather than capture the device.
    // `sceneRenderOnly` IS the offline path.
    const services = path.resolve(__dirname, '../services');
    const exporters = [
      'core-track-freeze.ts', // the freeze (#591 C: track-freeze-service forks every freeze to it)
      // (the per-layer stem renderer is gone: #591 C, its caller-less service went with the retired music DB)
    ];

    for (const file of exporters) {
      const source = fs.readFileSync(path.join(services, file), 'utf8');
      expect(source).toContain('sceneRenderOnly');
    }
  });

  test('no export path consults the master monitor chain', () => {
    const services = path.resolve(__dirname, '../services');
    const offenders = [services, path.join(services, 'arranger')]
      .flatMap((dir: string) =>
        fs
          .readdirSync(dir)
          .filter((entry: string) => /(freeze|export|render)/i.test(entry) && entry.endsWith('.ts'))
          .map((entry: string) => path.join(dir, entry))
      )
      .filter((file: string) => {
        const source = fs.readFileSync(file, 'utf8');
        return /masterMonitor|MasterMonitor/.test(source);
      });

    expect(offenders).toEqual([]);
  });
});
