/**
 * The app's main process loads every built-in panel before its window opens, and draws none of them: what draws is loaded
 * when the drawing is asked for. Read from the panels' built files, as the app loads them.
 */
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import path from 'path';

const DRAWS = /^(react|react-dom|react\/jsx-runtime|lucide-react)$/;
const SDK = '@signalsandsorcery/plugin-sdk';
const app = createRequire(path.join(__dirname, '../../../package.json'));
/** The rest use the SDK's own functions in the main process, and with it comes React. */
const WITHOUT_SDK = ['synth-generator', 'bass-generator', 'arp-generator', 'pad-generator', 'ensemble-generator', 'loops', 'stems', 'recorder', 'animate', 'freesound'];
const WITH_SDK = ['drum-generator', 'instrument-generator', 'text2voice-generator', 'mix-assets'];

/** Runs a built file and keeps the names it asks for: at its top, and for its drawing. */
function load(name: string): { top: string[]; drawing: string[]; drawn: unknown } {
  const file = app.resolve(`@signalsandsorcery/${name}`);
  const own = createRequire(file);
  let asked: string[] = [];
  const module = { exports: {} as { default: new () => { getUIComponent(): unknown } } };
  const run = new Function('module', 'exports', 'require', readFileSync(file, 'utf8')) as (...given: unknown[]) => void;
  run(module, module.exports, (wanted: string) => { asked.push(wanted); return own(wanted) as unknown; });
  const top = asked;
  asked = [];
  const drawn = new module.exports.default().getUIComponent();
  return { top, drawing: asked, drawn };
}

describe('a built-in panel in the main process', () => {
  it.each([...WITHOUT_SDK, ...WITH_SDK])('%s loads what draws only when its drawing is asked for', (name) => {
    const { top, drawing, drawn } = load(name);
    expect(top.filter((wanted) => DRAWS.test(wanted) || (wanted === SDK && WITHOUT_SDK.includes(name)))).toEqual([]);
    expect(drawing).toContain('react');
    expect(typeof drawn).toBe('function');
  });

  it('does not load a whole set of icons with the SDK', () => {
    expect(readFileSync(app.resolve(SDK), 'utf8')).not.toMatch(/require\("lucide-react"\)/);
  });
});
