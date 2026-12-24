import { execFileSync } from 'node:child_process';
import type { Page } from '@playwright/test';
import { expect } from './fixtures/electron-fixture';
import { tool } from './tones';

/** What specs with an installed plug-in instrument (Surge XT) share, on Desktop: STUDIO_PLUGIN_FLOWS=1. */

/** How many windows on the screen belong to a process, as macOS lists them. */
export const windowsOf = (pid: number): number => Number(execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `
  ObjC.import('CoreGraphics');
  ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1, 0)))
    .filter(w => w.kCGWindowOwnerPID === ${pid} && w.kCGWindowBounds.Width > 100 && w.kCGWindowBounds.Height > 100).length`], { timeout: 10_000 }));

/** A new profile looks for plug-ins first; until then none can be loaded, and the tools say so. */
export const scanned = (page: Page) => expect.poll(async () => ((await tool(page, 'list_instruments', { nonce: Math.random() })).instruments as { name: string }[]).map(({ name }) => name),
  { timeout: 60_000, message: 'the instrument these tests use is found' }).toContain('Surge XT');
