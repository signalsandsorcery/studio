/**
 * CLI ↔ UI parity harness.
 *
 * Every spec under `cli-ui-parity/` uses this instead of the vanilla
 * electron-fixture so the three-phase pattern is uniform:
 *
 *   1. READ baseline UI state via a page object
 *   2. POST `{action, params}` to /api/v1/execute via `cli`
 *   3. ASSERT the UI reflects the mutation
 *
 * The harness owns the lifecycle (app launch, API-server readiness,
 * project-binding precondition) so specs stay focused on the mapping
 * between one action and its UI surface.
 */

import {
  test as electronTest,
  expect as electronExpect,
} from '../fixtures/electron-fixture';
import { CliHttpHelper } from '../fixtures/http-helper';
import type { Locator, Page } from '@playwright/test';

export { electronExpect as expect };

// ---------------------------------------------------------------------------
// Page objects — thin locator wrappers keyed on existing data-testids.
// Keep them small: one file per surface, one method per observable.
// ---------------------------------------------------------------------------

class ScenesPage {
  constructor(private page: Page) {}

  all(): Locator {
    return this.page.locator('[data-testid="scene-button"]');
  }

  byName(name: string): Locator {
    // Scene name renders inside a <span title={scene.name}> child.
    return this.page.locator(`[data-testid="scene-button"]:has([title="${name}"])`);
  }

  byId(id: string): Locator {
    return this.page.locator(`[data-testid="scene-button"][data-scene-id="${id}"]`);
  }

  async count(): Promise<number> {
    return this.all().count();
  }

  async names(): Promise<string[]> {
    return this.all().evaluateAll((nodes) =>
      nodes.map((n) => n.querySelector('[title]')?.getAttribute('title') ?? '')
    );
  }

  async activeId(): Promise<string | null> {
    // Both scene navigators (horizontal SceneNavigator and
    // VerticalSceneNavigator) set `data-active="true"` on the active
    // entry. We also accept any legacy scene-button with that
    // attribute for future renderers.
    const active = this.page.locator(
      '[data-testid="scene-button"][data-active="true"], [data-testid$="-scene"][data-active="true"]'
    );
    const count = await active.count();
    if (count === 0) return null;
    return active.first().getAttribute('data-scene-id');
  }

  addButton(): Locator {
    return this.page.locator('[data-testid="add-scene-button"]');
  }

  deleteButton(): Locator {
    return this.page.locator('[data-testid="delete-scene-button"]');
  }
}

class TracksPage {
  constructor(private page: Page) {}

  all(): Locator {
    return this.page.locator('[data-testid="track-input"]');
  }

  audioAll(): Locator {
    return this.page.locator('[data-testid="audio-track-input"]');
  }

  sampleAll(): Locator {
    return this.page.locator('[data-testid="sample-track-input"]');
  }

  async count(): Promise<number> {
    return this.all().count();
  }

  muteButton(trackLocator: Locator): Locator {
    return trackLocator.locator(
      '[data-testid="audio-mute-button"], [data-testid="sample-mute-button"]'
    );
  }

  soloButton(trackLocator: Locator): Locator {
    return trackLocator.locator(
      '[data-testid="audio-solo-button"], [data-testid="sample-solo-button"]'
    );
  }
}

class TransportPage {
  constructor(private page: Page) {}

  playButton(): Locator {
    return this.page.locator('[data-testid="deck-play-button"]').first();
  }

  bpmDisplay(): Locator {
    return this.page.locator('[data-testid="bpm-display"]');
  }

  async bpm(): Promise<number | null> {
    const el = this.bpmDisplay().first();
    if ((await el.count()) === 0) return null;
    const raw = await el.getAttribute('data-bpm');
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
}

class JobsPage {
  constructor(private page: Page) {}

  progressBar(): Locator {
    return this.page.locator('[data-testid="sequencer-progress-bar"]');
  }
}

class MusicalContextPage {
  constructor(private page: Page) {}

  container(): Locator {
    return this.page.locator('[data-testid="musical-context"]');
  }

  async keyTonic(): Promise<string | null> {
    const el = this.container().first();
    if ((await el.count()) === 0) return null;
    return el.getAttribute('data-key-tonic');
  }
}

// ---------------------------------------------------------------------------
// App surface aggregator
// ---------------------------------------------------------------------------

export class AppPage {
  readonly scenes: ScenesPage;
  readonly tracks: TracksPage;
  readonly transport: TransportPage;
  readonly jobs: JobsPage;
  readonly musicalContext: MusicalContextPage;

  constructor(readonly page: Page) {
    this.scenes = new ScenesPage(page);
    this.tracks = new TracksPage(page);
    this.transport = new TransportPage(page);
    this.jobs = new JobsPage(page);
    this.musicalContext = new MusicalContextPage(page);
  }

  /**
   * Wait for the renderer to settle after a CLI mutation.
   *
   * The broadcast path is: api-server → mutation IPC → 500ms debounce
   * → reloadTracks() → React re-render. A fixed pause is the simplest
   * reliable gate; specs should ALSO wrap follow-up assertions in
   * `expect.poll(...)` or `toBeVisible({ timeout })` so a slow reload
   * doesn't flake.
   */
  async waitForReactivity(): Promise<void> {
    // 500ms debounce + slack for reload RPC round-trip + React paint.
    await this.page.waitForTimeout(800);
  }

  /**
   * True if the app currently has a bound project. Specs use this in
   * `beforeAll` to skip gracefully when the test environment lacks a
   * bound project (CI, fresh machine, etc.) — we report the gap
   * rather than silently producing a false-green.
   */
  async hasBoundProject(): Promise<boolean> {
    try {
      const project = await this.page.evaluate(async () =>
        window.electronAPI.projectBinding.getCurrentProject()
      );
      return Boolean(project?.success && project.project);
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// Extended test with cli + app fixtures
// ---------------------------------------------------------------------------

interface ParityFixtures {
  cli: CliHttpHelper;
  app: AppPage;
}

export const test = electronTest.extend<ParityFixtures>({
  cli: async ({ page }, use) => {
    const cli = new CliHttpHelper();
    await cli.waitForReady();
    // Touch `page` so Playwright keeps it alive for the test
    electronExpect(page).toBeDefined();
    await use(cli);
  },
  app: async ({ page }, use) => {
    const app = new AppPage(page);
    await use(app);
  },
});
