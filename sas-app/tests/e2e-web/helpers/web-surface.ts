import { test } from '@playwright/test';

/**
 * What Studio on the Web leaves to Desktop Lab: every panel but Scenes, Contract, Drums, Synths, Animate and the Recorder
 * (src/renderer/services/browserPanels.ts), and the timeline of the Arranger (ArrangementPane.tsx). Their tests stay here
 * for the day the Web shows them again: set this to false, and they run. web-actions.spec.ts holds the list of panels.
 */
export const WEB_HIDES_PANELS_AND_TIMELINE: boolean = true;

/** Skips the test, or every test of the file when called outside one. Names the Desktop test that covers the same thing. */
export function onlyOnDesktop(what: string, desktopSpec: string): void {
  test.skip(WEB_HIDES_PANELS_AND_TIMELINE, `${what} is not on the Web; on Desktop: tests/e2e-electron/${desktopSpec}`);
}
