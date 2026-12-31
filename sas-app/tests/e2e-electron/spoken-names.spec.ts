import type { Page } from '@playwright/test';
import { apiReady } from '../flows/studio-page';
import { arrangeSong } from './arranged';
import { expect, test } from './fixtures/electron-fixture';
import { isolated } from './isolated-profile';
import { tool } from './tones';

/** What a screen reader says: every window has a name, and every control in it a name in words, from the browser's own accessibility tree. */

type Node = { nodeId: string; ignored: boolean; role?: { value: string }; name?: { value: string }; childIds?: string[]; backendDOMNodeId?: number };
const CONTROLS = new Set(['button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'link', 'menuitem', 'DisclosureTriangle', 'PopUpButton']);

/** The controls inside `selector` that are announced without a word: no letter in the name, or only one. */
async function unnamed(page: Page, selector: string): Promise<{ controls: number; without: string[] }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('Accessibility.enable');
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    expect(nodeId, `${selector} is there`).toBeGreaterThan(0);
    const { nodes } = await cdp.send('Accessibility.queryAXTree', { nodeId }) as { nodes: Node[] };
    const controls = nodes.filter(({ ignored, role }) => !ignored && CONTROLS.has(role?.value ?? ''));
    const without: string[] = [];
    for (const { role, name, backendDOMNodeId } of controls) {
      if (/\p{L}{2}|\d|^(A A|B B)$/u.test(name?.value ?? '')) continue; // A and B are the names of the scenes here
      const { outerHTML } = await cdp.send('DOM.getOuterHTML', { backendNodeId: backendDOMNodeId });
      without.push(`${role!.value} "${name?.value ?? ''}": ${outerHTML.replace(/\sclass="[^"]*"/, '').slice(0, 160)}`);
    }
    return { controls: controls.length, without };
  } finally { await cdp.detach(); }
}

test.describe('What a screen reader hears in a disposable desktop profile', () => {
  test.skip(!isolated, 'Dedicated isolated native runner required');
  test.setTimeout(120_000);

  test('every window and every control in it has a name in words', async ({ page }, info) => {
    const problems: Record<string, string[]> = {};
    const hear = async (what: string, selector: string, atLeast: number) => {
      const { controls, without } = await unnamed(page, selector);
      console.log(`${what}: ${controls} controls, ${without.length} without a name`);
      if (controls < atLeast) problems[`${what}, fewer controls than expected`] = [String(controls)];
      if (without.length) problems[what] = without;
    };
    const dialog = (name: string | RegExp) => page.getByRole('dialog', { name });

    await apiReady(page);
    await expect(dialog('Select a project')).toBeVisible();
    await hear('project selector', '[data-testid="project-binding-modal"]', 2);

    const song = await arrangeSong(page, name => info.outputPath(name));
    await hear('title bar, scenes and panels', '#root', 40);

    await page.getByTestId('arrangement-export').first().click();
    await expect(dialog('Export the arrangement')).toBeVisible();
    await page.getByTestId('export-preset').selectOption('custom');
    await page.getByTestId('export-tail-mode').selectOption('fixed');
    await hear('export', '[data-testid="arrangement-export-overlay"]', 12);
    await page.keyboard.press('Escape');
    const open = page.getByTestId('arrangement-export-overlay');
    if (await open.count()) await open.getByRole('button', { name: /close|cancel/i }).first().click();
    await expect(open).toHaveCount(0);

    await page.keyboard.press('ControlOrMeta+,');
    await expect(dialog('Settings')).toBeVisible();
    const sections = dialog('Settings').locator('button[aria-expanded="false"], [role="tab"], details:not([open]) > summary');
    for (let i = await sections.count(); i > 0; i--) await sections.nth(i - 1).click();
    await page.waitForTimeout(500);
    await hear('settings', '[role="dialog"][aria-label="Settings"]', 10);
    await page.keyboard.press('Escape');

    await page.keyboard.press('ControlOrMeta+/');
    await expect(dialog('Keyboard Shortcuts')).toBeVisible();
    await hear('shortcuts', '[data-testid="keyboard-shortcuts"]', 1);
    await page.keyboard.press('Escape');

    await tool(page, 'project_close', {});
    await expect(dialog('Select a project')).toBeVisible();
    await expect(dialog('Select a project').getByRole('button', { name: /^Remove .+ from the list$/ }).first()).toBeVisible();
    await hear('project selector with a song in it', '[data-testid="project-binding-modal"]', 4);
    expect(problems, JSON.stringify(problems, null, 1)).toEqual({});
    expect(song.projectId).toBeTruthy();
  });
});
