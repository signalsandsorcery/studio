import * as fs from 'fs';
import * as path from 'path';
import * as convertRun from '../../../src/main/services/convert/convert-run';
import { syntheticCloneDeps } from '../../../src/main/services/convert/__tests__/helpers/synthetic-clone-deps';

// The E1 driver also runs outside Jest. Adapt only these synthetic test calls.
export async function withGeneratedE1Clones<T>(
  output: string,
  fixture: string,
  run: () => Promise<T>,
): Promise<T> {
  const runConvert = convertRun.runConvert;
  const spy = jest.spyOn(convertRun, 'runConvert').mockImplementation((project, mode, deps) => {
    const root = path.join(fs.realpathSync(output), fixture);
    const media = path.join(root, 'media');
    if (deps.userData !== path.join(root, 'userData') || fs.realpathSync(media) !== media) {
      throw new Error('E1 clone fixture is outside its generated project');
    }
    const files = fs.readdirSync(media, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(media, entry.name));
    return runConvert(project, mode, { ...deps, clone: syntheticCloneDeps(root, files) });
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}
