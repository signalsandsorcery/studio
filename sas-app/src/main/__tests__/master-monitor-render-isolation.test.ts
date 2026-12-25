/**
 * A promise made to the user: "Freezing, exporting, or exporting to Ableton will never run audio through SoundID or
 * anything else on the master monitor chain."
 *
 * The chain stands behind the sound that goes to the device, and every export is rendered to a file without it. The
 * engine's own tests hold its half (crates/core/tests/monitor.rs). This is the app's: each export asks the engine for
 * that render, and none knows of the chain. If this fails, someone has made exported sound depend on what is only for
 * the room: stop and reconsider before "fixing" the test.
 */

import * as fs from 'fs';
import * as path from 'path';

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
