/**
 * @jest-environment node
 *
 * S-390 effect-contract guard for the visible command layer (design C): a `ui.*` command's declared effect
 * `{ tool, emits }` must name a registered tool, and every event it lists must be one that tool DECLARES in its
 * `emits`; an undo tool must exist; every agent-facing command has its `ui_*` tool, and the app registers them.
 * Tools are found the way the IPC ledger guard finds them (AST over src/main/tools + workflows + tool-search).
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect } from '@jest/globals';
import { CORE_UI_COMMANDS, cliCommandForCommand, toolNameForCommand, type UiCommandDescriptor } from '../../shared/ui-commands/catalogue';
import { createAllUiTools } from '../tools/ui-command-tools';
import { collectDomainEventTypes, collectToolDefinitions, findTsFiles, parse, type ScannedToolDefinition } from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');
const toolDefs = new Map<string, ScannedToolDefinition>();
for (const file of [
  ...findTsFiles(path.join(MAIN_DIR, 'tools')),
  ...findTsFiles(path.join(MAIN_DIR, 'workflows')),
  path.join(MAIN_DIR, 'services', 'tool-search.ts'),
]) {
  collectToolDefinitions(parse(file), toolDefs);
}
const domainEventTypes = collectDomainEventTypes(parse(path.resolve(MAIN_DIR, '..', 'shared', 'types', 'domain-events.ts')));

describe('ui.* effect contract', () => {
  it('the scan found the tool universe', () => {
    expect(toolDefs.size).toBeGreaterThan(100);
    expect(toolDefs.has('dsl_track_volume')).toBe(true);
  });

  it.each(CORE_UI_COMMANDS.filter((d: UiCommandDescriptor) => d.effect !== null).map((d) => [d.id, d] as const))(
    '%s: its effect tool exists and declares every event the command lists',
    (_id: string, d: UiCommandDescriptor) => {
      const effect = d.effect!;
      const def = toolDefs.get(effect.tool);
      expect(def).toBeDefined();
      for (const event of effect.emits) {
        expect(domainEventTypes.has(event)).toBe(true);
        expect(Array.isArray(def?.emits) ? def?.emits : []).toContain(event);
      }
    }
  );

  it('every undo tool exists', () => {
    for (const d of CORE_UI_COMMANDS) {
      if (d.undo.kind === 'tool') expect(toolDefs.has(d.undo.tool)).toBe(true);
    }
  });

  it('a command with no effect is view-only or says why it has no undo', () => {
    for (const d of CORE_UI_COMMANDS.filter((c) => c.effect === null)) {
      expect(['view-only', 'none']).toContain(d.undo.kind);
    }
  });

  it('every agent command has its ui_* tool (name + CLI from the id), and nothing else is called ui_*', () => {
    const names = createAllUiTools().map((t) => t.name);
    for (const d of CORE_UI_COMMANDS.filter((c) => c.agent)) {
      expect(names).toContain(toolNameForCommand(d.id));
      expect(cliCommandForCommand(d.id).split(' ')[0]).toBe('ui');
    }
    const strays = [...toolDefs.keys()].filter((n) => n.startsWith('ui_') && !names.includes(n));
    expect(strays).toEqual([]);
  });

  it('the app registers them (register-all-tools.ts)', () => {
    const src = fs.readFileSync(path.join(MAIN_DIR, 'tools', 'register-all-tools.ts'), 'utf8');
    expect(src).toMatch(/registry\.registerAll\(withCategory\(uiTools, 'ui'\)/);
  });
});
