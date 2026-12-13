/**
 * Built-in panel parity: main-process registration vs renderer wiring.
 *
 * A built-in plugin has to be declared in THREE places to actually appear:
 *
 *   1. `src/plugins/index.ts`                — registers it with the registry
 *   2. `DEFAULT_BUILTIN_PANEL_ORDER`         — first-paint order + the
 *      (LoopWorkstation.tsx)                   accordion mutual-exclusivity group
 *   3. `builtinPanelById` entries            — plugin instance, host, subtitle
 *      (LoopWorkstation.tsx)
 *
 * Miss (3) and the section map returns `null`: the panel silently never
 * renders, even when the registry reports it and the user enables it in
 * Settings → Plugins. Miss (2) and it renders, but outside the accordion group,
 * so clicking it stacks on top of whatever was open instead of replacing it.
 *
 * That second failure is not hypothetical — the Timbre Graph panel shipped with
 * exactly it, which is why LoopWorkstation.tsx carries a comment about hardcoded
 * id lists drifting. The comment kept (2) and (3) honest with each other but
 * nothing tied either back to (1), so a newly registered plugin could still go
 * missing. This closes that.
 *
 * Deliberately a SOURCE-level check rather than a render test: the descriptor
 * table lives inside the component's `useMemo`, so it cannot be imported, and a
 * render test would need every panel's mock scaffolding just to notice an
 * absence.
 */

import * as fs from 'fs';
import * as path from 'path';

const SRC = path.join(__dirname, '..', '..', '..');
const PLUGINS_INDEX = path.join(SRC, 'plugins', 'index.ts');
const LOOP_WORKSTATION = path.join(SRC, 'renderer', 'components', 'LoopWorkstation.tsx');

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

/**
 * How many built-ins the main process registers.
 *
 * Counted rather than name-matched on purpose: a package name is NOT the
 * plugin id (`@signalsandsorcery/chat` registers as `.../chat-panel`), so
 * comparing import specifiers to panel ids produces false failures. Every
 * registration entry has exactly one `plugin: new X()`, which is stable.
 */
function registeredBuiltinCount(): number {
  return read(PLUGINS_INDEX).match(/plugin: new /g)?.length ?? 0;
}

/** Ids listed in the renderer's first-paint order array. */
function defaultPanelOrderIds(): string[] {
  const src = read(LOOP_WORKSTATION);
  const block = /const DEFAULT_BUILTIN_PANEL_ORDER:[^=]*=\s*\[([\s\S]*?)\];/.exec(src);
  if (!block) throw new Error('DEFAULT_BUILTIN_PANEL_ORDER not found in LoopWorkstation.tsx');
  return [...block[1].matchAll(/'(@signalsandsorcery\/[a-z0-9-]+)'/g)].map((m) => m[1]);
}

/** Ids that have a panel descriptor (plugin + host + subtitle). */
function descriptorIds(): string[] {
  const src = read(LOOP_WORKSTATION);
  return [...src.matchAll(/^\s*id: '(@signalsandsorcery\/[a-z0-9-]+)',$/gm)].map((m) => m[1]);
}

describe('built-in panel parity', () => {
  it('finds all three lists', () => {
    expect(registeredBuiltinCount()).toBeGreaterThan(10);
    expect(defaultPanelOrderIds().length).toBeGreaterThan(10);
    expect(descriptorIds().length).toBeGreaterThan(10);
  });

  it('gives every registered built-in a renderer panel descriptor', () => {
    // One short means `builtinPanelById.get(id)` is undefined for some plugin
    // and its section renders as null — invisible even once enabled.
    expect(descriptorIds()).toHaveLength(registeredBuiltinCount());
  });

  it('lists every registered built-in in DEFAULT_BUILTIN_PANEL_ORDER', () => {
    // This array is also the accordion mutual-exclusivity group: a panel left
    // out of it opens on top of whatever was already open rather than
    // replacing it — the bug the Timbre Graph panel shipped with.
    expect(defaultPanelOrderIds()).toHaveLength(registeredBuiltinCount());
  });

  it('keeps the order array and the descriptor table on exactly the same set', () => {
    expect([...defaultPanelOrderIds()].sort()).toEqual([...descriptorIds()].sort());
  });

  it('has no duplicate ids in either renderer list', () => {
    expect(new Set(defaultPanelOrderIds()).size).toBe(defaultPanelOrderIds().length);
    expect(new Set(descriptorIds()).size).toBe(descriptorIds().length);
  });
});
