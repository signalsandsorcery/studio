/**
 * S-335: src/output.ts carries a MANUAL copy of sas-app's tool-result unions
 * (sas-app/src/shared/types/tool-result.ts). The copy fell ten failure
 * categories behind (render_in_progress, freeze_in_progress,
 * clarification_needed, …) and seven prerequisite ids, without anything
 * noticing. This pins the copy to the app's unions when the two repos sit
 * side by side in the monorepo; standalone (no sibling sas-app), it skips.
 */
import * as fs from 'fs';
import * as path from 'path';

const APP_TYPES = path.join(__dirname, '..', '..', '..', 'sas-app', 'src', 'shared', 'types', 'tool-result.ts');
const CLI_TYPES = path.join(__dirname, '..', 'output.ts');

/** The string literals of `export type <name> = 'a' | 'b' | …;` in a source file. */
function unionLiterals(source: string, name: string): string[] {
  const match = new RegExp(`export type ${name} =([^;]*);`).exec(source);
  if (!match) throw new Error(`export type ${name} not found`);
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

const describeWithApp = fs.existsSync(APP_TYPES) ? describe : describe.skip;

describeWithApp('output.ts mirrors sas-app tool-result unions', () => {
  const app = fs.existsSync(APP_TYPES) ? fs.readFileSync(APP_TYPES, 'utf-8') : '';
  const cli = fs.readFileSync(CLI_TYPES, 'utf-8');

  it.each(['RemediationCategory', 'PrereqId', 'PrereqStatus'])('%s matches the app, member for member', (name) => {
    expect(unionLiterals(cli, name)).toEqual(unionLiterals(app, name));
  });
});


const APP_REGISTRY_TYPES = path.join(path.dirname(APP_TYPES), 'tool-registry.types.ts');
const testWithRegistry = fs.existsSync(APP_REGISTRY_TYPES) ? it : it.skip;
testWithRegistry('CLI keeps the optional errorDetails field from OperationResult', () => {
  const app = fs.readFileSync(APP_REGISTRY_TYPES, 'utf8');
  const cli = fs.readFileSync(CLI_TYPES, 'utf8');
  const declaration = /\berrorDetails\?\s*:\s*Record<string,\s*unknown>\s*;/;
  expect(app).toMatch(declaration);
  expect(cli).toMatch(declaration);
});
