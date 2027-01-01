import { readFileSync } from 'fs';
import { join } from 'path';
import * as sdk from '../index';

const root = join(__dirname, '../..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const hostTypes = readFileSync(join(root, 'src/types/plugin-sdk.types.ts'), 'utf8');

describe('the README', () => {
  it('imports only what the SDK exports', () => {
    const imports = [...readme.matchAll(/import \{([^}]+)\} from '@signalsandsorcery\/plugin-sdk'/g)];
    const names = imports.flatMap(([, list]) => list.replace(/\/\/.*$/gm, '').split(',').map((name) => name.trim()).filter(Boolean));
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((name) => !(name in sdk))).toEqual([]);
  });

  it('lists only methods that PluginHost has', () => {
    const overview = readme.slice(readme.indexOf('## PluginHost API Overview'), readme.indexOf('## Error Codes'));
    const methods = [...overview.matchAll(/^\| `(\w+)\??\(/gm)].map(([, name]) => name);
    expect(methods.length).toBeGreaterThan(40);
    expect(methods.filter((name) => !new RegExp(`^  ${name}\\??[(:<]`, 'm').test(hostTypes))).toEqual([]);
  });
});
