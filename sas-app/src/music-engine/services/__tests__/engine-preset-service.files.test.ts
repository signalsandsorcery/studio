/** @jest-environment node */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { EnginePresetService } from '../engine-preset-service';

const PRESET = 'Generated preset';
const STATE = Buffer.from('synthetic preset state').toString('base64');

describe('EnginePresetService category files', () => {
  let root: string;
  let service: EnginePresetService;
  let logError: jest.SpyInstance;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-preset-files-'));
    service = new EnginePresetService(root);
    logError = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    logError.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeManifest(category: string): Promise<void> {
    await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({
      plugin: 'Surge XT', version: '1.0', presets: [{ name: PRESET, category }],
    }));
  }

  async function writeCategory(fileName: string, state = STATE): Promise<void> {
    await fs.writeFile(path.join(root, fileName), JSON.stringify({ [PRESET]: state }));
  }

  const categoryFiles = ['Fx-Hi', 'Fx-Low', 'Basses-Lo'];
  if (process.platform === 'linux') {
    categoryFiles.push('FX-Hi', 'FX-Low');
  }

  it.each(categoryFiles)('loads the only %s.json with a mixed-case request', async (category) => {
    await writeManifest(category);
    await writeCategory(`${category}.json`);
    const requestedCategory = category.toUpperCase();

    expect(await service.getPresetsForCategory(requestedCategory)).toEqual([PRESET]);
    expect(await service.getPreset(requestedCategory, PRESET)).toEqual({
      name: PRESET, category: requestedCategory, state: STATE,
    });
    expect(await service.verifySetup()).toMatchObject({ valid: true, missing: [] });
  });

  it('reports a category file absent even if that name exists in a subdirectory', async () => {
    await writeManifest('Fx-Hi');
    await fs.mkdir(path.join(root, 'nested'));
    await writeCategory(path.join('nested', 'Fx-Hi.json'));

    expect(await service.getPreset('fx-hi', PRESET)).toBeNull();
    expect(await service.verifySetup()).toMatchObject({ valid: false, missing: ['Fx-Hi.json'] });
  });

  if (process.platform === 'linux') {
    it('rejects an immediate directory or a symlink with the category filename', async () => {
      await writeManifest('Fx-Hi');
      const categoryPath = path.join(root, 'Fx-Hi.json');
      await fs.mkdir(categoryPath);
      expect(await service.getPreset('fx-hi', PRESET)).toBeNull();
      expect(logError.mock.calls[0][1]).toEqual(expect.objectContaining({
        message: 'Preset category path is not a regular file: Fx-Hi.json',
      }));

      await fs.rmdir(categoryPath);
      await writeCategory('other.json');
      await fs.symlink('other.json', categoryPath);
      expect(await service.getPreset('fx-hi', PRESET)).toBeNull();
      expect(await service.verifySetup()).toMatchObject({ valid: false, missing: ['Fx-Hi.json'] });
    });

    it('rejects colliding names for both fresh and cached lookups', async () => {
      await writeManifest('Fx-Hi');
      await writeCategory('Fx-Hi.json');
      expect(await service.getPreset('fx-hi', PRESET)).toMatchObject({ state: STATE });

      const collisionState = Buffer.from('different synthetic state').toString('base64');
      await writeCategory('FX-Hi.json', collisionState);
      const coldService = new EnginePresetService(root);
      await expect(coldService.getPreset('fx-hi', PRESET)).resolves.toBeNull();
      await expect(service.getPreset('fx-hi', PRESET)).resolves.toBeNull();
      expect(logError.mock.calls[0][1]).toEqual(expect.objectContaining({
        message: 'Ambiguous preset category filename: Fx-Hi.json',
      }));
      expect(await service.verifySetup()).toMatchObject({ valid: false, missing: ['Fx-Hi.json'] });

      await fs.unlink(path.join(root, 'Fx-Hi.json'));
      expect(await service.getPreset('fx-hi', PRESET)).toMatchObject({ state: collisionState });
      expect(await service.verifySetup()).toMatchObject({ valid: true, missing: [] });
    });
  }
});
