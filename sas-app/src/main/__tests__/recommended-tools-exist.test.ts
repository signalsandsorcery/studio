/**
 * Every tool the app recommends must exist in the ToolRegistry.
 *
 * Next steps, remediations, prerequisites, goal routes and CLI examples name tools as strings, so deleting or renaming
 * a tool leaves them pointing at nothing: `create_transition` was still recommended long after it was replaced by
 * `create_transition_scene`. (chat-promoted-tools-exist and chat-prompt-tool-names guard the chat plugin's names.)
 */

import * as fs from 'fs';
import * as path from 'path';

import { collectToolDefinitions, findTsFiles, parse, type ScannedToolDefinition } from './helpers/ast-scan';

const MAIN_DIR = path.resolve(__dirname, '..');

const defs = new Map<string, ScannedToolDefinition>();
for (const file of [...['tools', 'workflows'].flatMap((d) => findTsFiles(path.join(MAIN_DIR, d))), path.join(MAIN_DIR, 'services', 'tool-search.ts')]) {
  collectToolDefinitions(parse(file), defs);
}

/** `tool: 'name', args:` (a next step, a remediation, a suggested fix) and `sas run name` (a CLI line).
 * A plugin's skill (`plugin:<id>:<skill>`) is registered at run time and is not checked here. */
const RECOMMENDS = [/\btool: '([a-z][a-z0-9_]*)', args:/g, /\bsas run (?!plugin:)([a-z][a-z0-9_]*)/g];
/** The goal router's own rows: `tool: 'name',` */
const ROUTER = path.join(MAIN_DIR, 'services', 'goal-router.ts');

const recommended = new Map<string, string>();
for (const file of findTsFiles(MAIN_DIR).filter((f) => !f.includes('__tests__'))) {
  fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    for (const pattern of file === ROUTER ? [/\btool: '([a-z][a-z0-9_]*)'/g] : RECOMMENDS) {
      for (const [, name] of line.matchAll(pattern)) {
        if (!recommended.has(name)) recommended.set(name, `${path.relative(MAIN_DIR, file)}:${i + 1}`);
      }
    }
  });
}

test('the scan finds the tools and the recommendations', () => {
  expect(defs.size).toBeGreaterThan(100);
  expect(recommended.size).toBeGreaterThan(50);
});

test('every recommended tool is registered', () => {
  expect([...recommended].filter(([name]) => !defs.has(name)).map(([name, at]) => `${name} (${at})`)).toEqual([]);
});
