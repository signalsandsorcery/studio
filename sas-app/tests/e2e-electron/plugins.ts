import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect } from './fixtures/electron-fixture';
import { tool } from './tones';

/** What specs with an installed plug-in instrument (Surge XT) share, on Desktop: STUDIO_PLUGIN_FLOWS=1. */

/** How many windows on the screen belong to a process, as macOS or the X server lists them. Windows has no such list here. */
export const windowsOf = (pid: number): number => {
  if (process.platform === 'darwin') return Number(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
  ObjC.import('CoreGraphics');
  ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)))
    .filter(w => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100).length`], { timeout: 10_000 }));
  const ask = (program: string, ...args: string[]): string => execFileSync(program, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  // Nothing manages the windows of a test display, so each window of a program is a child of the root.
  return [...ask('/usr/bin/xwininfo', '-root', '-children').matchAll(/^\s+(0x[0-9a-f]+) .*? (\d+)x(\d+)\+/gm)].filter(([, id, width, height]) => {
    if (Number(width) <= 100 || Number(height) <= 100) return false;
    try { return ask('/usr/bin/xprop', '-id', id!, '_NET_WM_PID').endsWith(`= ${pid}\n`) && ask('/usr/bin/xwininfo', '-id', id!).includes('IsViewable'); } catch { return false; } // it is gone
  }).length;
};

/** A new profile looks for plug-ins first; until then none can be loaded, and the tools say so. */
export const scanned = (page: Page) => expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name),
  { timeout: 60_000, message: 'the instrument these tests use is found' }).toContain('Surge XT');

/** The sounds of Surge XT that every release carries. Git does not hold them: a build folder gets them by a copy. */
export const soundsAreHere = (): void => expect(existsSync(join(__dirname, '../../resources/synth-presets/SurgeXT/manifest.json')),
  'resources/synth-presets with the sounds of Surge XT is in this build folder').toBe(true);
