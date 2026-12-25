/**
 * Settings shows a version and a sentence with each panel's name. Desktop reads it from the panel's class, Web from its plugin.json: they
 * say the same, and they say it to a musician, not to someone who builds panels.
 */
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../../../..');
const PANELS = [
  'sas-animate-plugin', 'sas-arpeggiator-plugin', 'sas-bass-plugin', 'sas-drum-plugin', 'sas-ensemble-plugin',
  'sas-freesound-plugin', 'sas-instrument-plugin', 'sas-loops-plugin', 'sas-pad-plugin', 'sas-recorder', 'sas-stems-plugin',
  'sas-synth-plugin', 'sas-text2voice-plugin',
];

describe.each(PANELS)('the description of %s', (panel) => {
  const { description } = JSON.parse(fs.readFileSync(path.join(ROOT, panel, 'plugin.json'), 'utf8')) as { description: string };

  it('is one short sentence in plain words', () => {
    expect(description.length).toBeLessThanOrEqual(110);
    expect(description).toMatch(/\.$/);
    expect(description).not.toMatch(/LLM|schema|mechanical|deterministic|validator|engine|config|metadata|MIDI|Surge|AI-powered/i);
  });

  it('is written once, as the version is: the class takes them from plugin.json', () => {
    const source = fs.readFileSync(path.join(ROOT, panel, 'index.ts'), 'utf8');
    expect(source).toMatch(/readonly description = \w*[mM]anifest\.description;/);
    expect(source).toMatch(/readonly version = \w*[mM]anifest\.version;/);
  });
});
