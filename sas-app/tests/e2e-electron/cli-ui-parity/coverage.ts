/**
 * Which tools that change something have no test, from the tools' own list: compared in a unit (tool-tests-guard) and,
 * with the panels' tools, in the running app (coverage-gate.spec.ts).
 */
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { SEEN_ELSEWHERE, TO_VALIDATE_LATER, UNSEEN } from './tools-unseen';

export interface ListedTool { name: string; readOnly?: boolean }

/** A tool only reads when the app marks it `readOnly`, or when its name says so. */
const READS = /_(get|list|find|search)_|^(get|list|search)_|^(project_get_status|CheckSurgeXTLoadable|tool_search)$/;
export const changing = (tools: readonly ListedTool[]): string[] => tools.filter(({ name, readOnly }) => !readOnly && !READS.test(name)).map(({ name }) => name);

/** The tools that a spec in this folder calls: cli.execute('name', …). */
function called(): Set<string> {
  const specs = readdirSync(__dirname).filter(file => file.endsWith('.spec.ts') && file !== 'coverage-gate.spec.ts');
  return new Set(specs.flatMap(file => [...readFileSync(path.join(__dirname, file), 'utf8').matchAll(/cli\.execute\(\s*['"]([a-zA-Z0-9_]+)['"]/g)].map(([, name]) => name!)));
}

/** What is wrong with the lists of tools-unseen.ts, for the tools in `names`; all empty when nothing is. `known`: whether a listed name can be judged here. */
export function gaps(names: readonly string[], known: (name: string) => boolean = () => true): Record<string, string[]> {
  const tested = called(), later = Object.keys(TO_VALIDATE_LATER), unseen = Object.values(UNSEEN).flat();
  const listed = [...SEEN_ELSEWHERE.flatMap(([, , tools]) => tools), ...unseen, ...later];
  return {
    'in no list and without a test': names.filter(name => !tested.has(name) && !listed.includes(name)).sort(),
    'listed, but not a tool that changes something': listed.filter(name => known(name) && !names.includes(name)),
    'has a test now: take it off the list': [...unseen, ...later].filter(name => tested.has(name)),
    'listed twice': listed.filter((name, i) => listed.indexOf(name) !== i),
  };
}
export const NO_GAPS = { 'in no list and without a test': [], 'listed, but not a tool that changes something': [], 'has a test now: take it off the list': [], 'listed twice': [] };
