import { existsSync, readdirSync, readFileSync } from 'fs';
import path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { webPanelsPlugin } = require('../web-panels') as { webPanelsPlugin(): { transform(code: string, id: string): { code: string } | null; renderChunk(this: { error(words: string): void }, code: string): null } };
const root = path.join(__dirname, '../../..');
const panels = readdirSync(root).filter((name) => /^sas-(\w+-plugin|mix-assets|recorder)$/.test(name) && name !== 'sas-plugin-sdk')
  .map((name) => path.join(root, name, 'index.ts')).filter(existsSync);

describe('the panels on the page', () => {
  it('has all panels that ask for their drawing', () => expect(panels).toHaveLength(14));

  it.each(panels.map((file) => [path.basename(path.dirname(file)), file]))('%s draws without asking for a file, which a browser cannot', (_name, file) => {
    const made = webPanelsPlugin().transform(readFileSync(file, 'utf8'), file)!.code;
    expect(made).not.toMatch(/\brequire\(/);
    expect(made).toMatch(/^import \* as itsDrawing from '\.\/\w+Panel';/);
  });

  it('stops the build when such a question is left in the page', () => {
    const error = jest.fn();
    webPanelsPlugin().renderChunk.call({ error }, 'x(){return require("./APanel").APanel}');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('require("./APanel")'));
  });
});
