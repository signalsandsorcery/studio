import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The metronome's switch, the same on both hosts: off by default, switched through the host's own door and through
 * the "Enable Click" button in the Recorder panel, kept across a reload, and the button inside the window at every
 * size the host has. Desktop's door is the agent tools (`metronome_get`, `metronome_set`); Web's is the page's audio
 * API. What is heard is not this flow's subject: the click's timing is tested where the click is made.
 */
export interface MetronomeHost {
  /** The "Enable Click" button in the Recorder panel. */
  toggle(): Locator;
  /** Whether this host's engine can click. When it cannot, the flow checks that the host says so and fakes nothing. */
  supported(): Promise<boolean>;
  /** What the host's own door says, not the button. */
  enabled(): Promise<boolean>;
  /** Switch through the host's own door. `ok` false is a refusal, with the host's words. */
  set(enabled: boolean): Promise<{ ok: boolean; message?: string }>;
  /** Load the page again and wait until the host's door answers. */
  reload(): Promise<void>;
  /** The button follows a switch made through the door without a reload (Desktop: an agent's switch). */
  buttonFollowsDoor: boolean;
  /** Window sizes to check the button in, in order; none when the host's window is not resized by tests. */
  sizes: ReadonlyArray<{ width: number; height: number }>;
}

/** Start from a loaded Studio with the metronome as a first run has it. */
export async function exerciseMetronome(page: Page, host: MetronomeHost) {
  const button = host.toggle();
  await expect(button, 'the Enable Click button is in the Recorder panel').toBeVisible();

  if (!await host.supported()) {
    // An engine without a click: the host says so, in the button and at the door, and nothing is switched.
    await expect(button, 'not pressed').toHaveAttribute('aria-pressed', 'false');
    await expect(button, 'disabled').toBeDisabled();
    await expect(button, 'it says why').toHaveAttribute('title', /no metronome/i);
    const refused = await host.set(true);
    expect(refused.ok, 'a switch is refused').toBe(false);
    expect(refused.message ?? '', 'with the reason').toMatch(/no metronome/i);
    expect(await host.enabled(), 'and nothing was switched').toBe(false);
    await expect(button, 'the button still not pressed').toHaveAttribute('aria-pressed', 'false');
    return;
  }

  // The door: off by default, on, kept across a reload, off again.
  expect(await host.enabled(), 'off on a first run').toBe(false);
  await expect(button, 'the button agrees').toHaveAttribute('aria-pressed', 'false');
  expect(await host.set(true), 'switched on through the door').toMatchObject({ ok: true });
  expect(await host.enabled(), 'the door says on').toBe(true);
  if (host.buttonFollowsDoor) await expect(button, 'the button follows the door without a reload').toHaveAttribute('aria-pressed', 'true');
  await host.reload();
  expect(await host.enabled(), 'still on after a reload').toBe(true);
  await expect(host.toggle(), 'and the button shows it').toHaveAttribute('aria-pressed', 'true');
  expect(await host.set(false), 'switched off through the door').toMatchObject({ ok: true });
  expect(await host.enabled(), 'the door says off').toBe(false);
  if (host.buttonFollowsDoor) await expect(host.toggle(), 'the button follows').toHaveAttribute('aria-pressed', 'false');
  else await host.reload();

  // The button: the same switch, and the door agrees with it.
  await expect(host.toggle(), 'not pressed before the click').toHaveAttribute('aria-pressed', 'false');
  await host.toggle().click();
  await expect(host.toggle(), 'pressed after the click').toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => host.enabled(), 'the door says on after the button').toBe(true);
  await host.reload();
  await expect(host.toggle(), 'still pressed after a reload').toHaveAttribute('aria-pressed', 'true');
  expect(await host.enabled(), 'and the door still says on').toBe(true);

  for (const size of host.sizes) {
    await page.setViewportSize(size);
    await expect(host.toggle(), `visible at ${size.width}x${size.height}`).toBeVisible();
    const box = await host.toggle().boundingBox();
    expect(box, `has a place at ${size.width}x${size.height}`).not.toBeNull();
    expect(box!.x, 'not cut off on the left').toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, 'not cut off on the right').toBeLessThanOrEqual(size.width);
  }

  await host.toggle().click();
  await expect(host.toggle(), 'not pressed after the second click').toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => host.enabled(), 'the door says off after the button').toBe(false);
}
