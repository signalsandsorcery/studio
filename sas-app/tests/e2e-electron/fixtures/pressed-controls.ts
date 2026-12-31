import { appendFileSync } from 'node:fs';
import type { BrowserContext, TestInfo } from '@playwright/test';

/**
 * Which controls of the window each test really used, for the coverage matrix. E2E_CONTROLS_LOG names a file; each test adds a
 * line with the controls that got a press, a key or a pull of the pointer from the outside, and those that stood in the window.
 * What a test calls in the page by itself, such as `element.click()`, does not count. Of two lines for a test the later one holds.
 */
const log = process.env.E2E_CONTROLS_LOG;

const all = new Map<TestInfo, { used: Set<string>; shown: Set<string> }[]>();

/** Runs in the page. */
function listen(): void {
  const page = window as unknown as { controlUsed?: (used: string[], shown: string[]) => Promise<void>; controlsWatched?: true };
  if (page.controlsWatched) return;
  page.controlsWatched = true;
  const CONTROL = 'button, a[href], input, select, textarea, summary, [contenteditable="true"], [draggable="true"], canvas[tabindex], [role=button], [role=slider], [role=menuitem], [role=tab], [role=checkbox], [role=switch], [role=option], [role=radio], [tabindex="0"]';
  const plain = (words: string): string => words.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, '*').replace(/\d+([.,]\d+)?/g, '#').replace(/\s+/g, ' ').trim().slice(0, 70);
  const nameOf = (control: Element): string => {
    const id = control.getAttribute('data-testid');
    const inside = control.closest('[data-testid^="accordion-section-"]')?.getAttribute('data-testid')?.replace('accordion-section-', '');
    const words = control.getAttribute('aria-label') ?? control.getAttribute('title') ?? control.getAttribute('placeholder') ?? control.textContent ?? '';
    return `${inside ? `${inside} / ` : ''}${id ? plain(id) : `${control.getAttribute('role') ?? control.tagName.toLowerCase()} "${plain(words)}"`}`;
  };
  const told = new Set<string>();
  const tell = (used: string[], shown: string[]): void => {
    const fresh = (kind: string, names: string[]) => [...new Set(names)].filter((name) => !told.has(kind + name) && told.add(kind + name));
    const [one, two] = [fresh('used ', used), fresh('shown ', shown)];
    if (one.length || two.length) void page.controlUsed?.(one, two).catch(() => undefined);
  };
  for (const kind of ['pointerdown', 'keydown', 'input', 'change', 'drop'] as const) {
    window.addEventListener(kind, (event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      const control = event.target.closest(CONTROL) ?? event.target.closest('[data-testid]');
      const used = control ? [nameOf(control)] : [];
      if (event instanceof KeyboardEvent && !['Control', 'Meta', 'Shift', 'Alt'].includes(event.key) && (event.ctrlKey || event.metaKey || control === null)) {
        used.push(`key ${[event.ctrlKey || event.metaKey ? 'Mod' : '', event.altKey ? 'Alt' : '', event.shiftKey ? 'Shift' : '', event.code].filter(Boolean).join('+')}`);
      }
      tell(used, []);
    }, { capture: true, passive: true });
  }
  window.setInterval(() => tell([], [...document.querySelectorAll(CONTROL)].filter((control) => control.getClientRects().length > 0).map(nameOf)), 1000);
}

export async function watchControls(context: BrowserContext, info: TestInfo): Promise<void> {
  if (!log) return;
  const used = new Set<string>(), shown = new Set<string>();
  await context.exposeBinding('controlUsed', (_, one: string[], two: string[]) => { one.forEach((name) => used.add(name)); two.forEach((name) => shown.add(name)); });
  await context.addInitScript(listen);
  await Promise.all(context.pages().map((page) => page.evaluate(listen).catch(() => undefined)));
  all.set(info, [...all.get(info) ?? [], { used, shown }]);
}

/** One line for the test that ends now. */
export function keepControls(info: TestInfo): void {
  if (!log) return;
  const parts = all.get(info) ?? [];
  all.delete(info);
  const together = (which: 'used' | 'shown'): string[] => [...new Set(parts.flatMap((part) => [...part[which]]))].sort();
  appendFileSync(log, `${JSON.stringify({ spec: info.titlePath[0], title: info.titlePath.slice(1).join(' › '), status: info.status, used: together('used'), shown: together('shown') })}\n`);
}
