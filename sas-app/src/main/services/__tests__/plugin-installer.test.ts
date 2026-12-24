/**
 * Unit tests for Plugin Installer Service
 *
 * Tests URL validation, git availability check, manifest validation,
 * ID conflict detection, and path security.
 * Does NOT perform actual git clones — uses mocks.
 */

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

// ─── Mocks ─────────────────────────────────────────────────────

const mockExecFile = jest.fn();
jest.mock('util', () => ({
  ...jest.requireActual('util'),
  promisify: (fn: unknown) => {
    // Only mock execFile
    if ((fn as { name?: string })?.name === 'execFile' || fn === require('child_process').execFile) {
      return mockExecFile;
    }
    return (jest.requireActual('util') as { promisify: (fn: unknown) => unknown }).promisify(fn);
  },
}));

jest.mock('../plugin-loader', () => ({
  getPluginsDirectory: jest.fn(() => path.join(os.tmpdir(), 'sas-test-plugins')),
  ensurePluginsDirectory: jest.fn(),
}));

const mockHas = jest.fn().mockReturnValue(false);
jest.mock('../plugin-registry', () => ({
  PluginRegistry: {
    getInstance: () => ({
      has: mockHas,
    }),
  },
}));

const mockDbPrepare = jest.fn().mockReturnValue({
  get: jest.fn().mockReturnValue(undefined),
  run: jest.fn(),
});

import { installFromGitHub } from '../plugin-installer';

// ─── Test Helpers ──────────────────────────────────────────────

// ─── Tests ─────────────────────────────────────────────────────

describe('Plugin Installer', () => {
  beforeEach(() => {
    mockExecFile.mockReset();
    mockHas.mockReset().mockReturnValue(false);
    mockDbPrepare.mockClear();

    // Clean up test plugins dir
    const pluginsDir = path.join(os.tmpdir(), 'sas-test-plugins');
    if (fs.existsSync(pluginsDir)) {
      fs.rmSync(pluginsDir, { recursive: true, force: true });
    }
    fs.mkdirSync(pluginsDir, { recursive: true });
  });

  afterAll(() => {
    const pluginsDir = path.join(os.tmpdir(), 'sas-test-plugins');
    if (fs.existsSync(pluginsDir)) {
      fs.rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  // ─── URL Validation ────────────────────────────────────────

  it('rejects non-GitHub URLs', async () => {
    const result = await installFromGitHub('https://gitlab.com/user/repo');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Only GitHub HTTPS URLs');
  });

  it('rejects HTTP (non-HTTPS) URLs', async () => {
    const result = await installFromGitHub('http://github.com/user/repo');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Only GitHub HTTPS URLs');
  });

  it('rejects empty URLs', async () => {
    const result = await installFromGitHub('');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Only GitHub HTTPS URLs');
  });

  it('rejects URLs with path traversal', async () => {
    const result = await installFromGitHub('https://github.com/user/../../../etc/passwd');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Only GitHub HTTPS URLs');
  });

  it('accepts valid GitHub HTTPS URL', async () => {
    // Mock git --version success
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });
    // Mock git clone failure (we just test URL passes validation)
    mockExecFile.mockRejectedValueOnce(new Error('clone failed intentionally'));

    const result = await installFromGitHub('https://github.com/user/my-plugin');
    // Should get past URL validation to the clone step
    expect(result.error).toContain('Git clone failed');
  });

  it('accepts GitHub URL with .git suffix', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });
    mockExecFile.mockRejectedValueOnce(new Error('clone failed intentionally'));

    const result = await installFromGitHub('https://github.com/user/my-plugin.git');
    expect(result.error).toContain('Git clone failed');
  });

  // ─── Git Availability ──────────────────────────────────────

  it('fails gracefully when git is not installed', async () => {
    mockExecFile.mockRejectedValueOnce(new Error('ENOENT'));

    const result = await installFromGitHub('https://github.com/user/my-plugin');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Git is not installed');
  });

  // ─── ID Conflict Detection ─────────────────────────────────

  it('detects already-installed plugin', async () => {
    mockHas.mockReturnValue(true);

    // Mock successful git operations
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });

    // Create the temp dir that clone would create
    const manifest = {
      id: '@user/existing-plugin',
      displayName: 'Existing Plugin',
      version: '1.0.0',
      description: 'Already installed',
      generatorType: 'midi',
      main: 'dist/index.js',
    };

    // Mock clone by creating dir in advance
    mockExecFile.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const destDir = args[args.length - 1] as string;
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'plugin.json'), JSON.stringify(manifest));
      return { stdout: '', stderr: '' };
    });

    const result = await installFromGitHub('https://github.com/user/existing-plugin');
    expect(result.success).toBe(false);
    expect(result.error).toContain('already installed');
  });

  // ─── Manifest Validation ───────────────────────────────────

  it('fails when plugin.json is missing', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });

    // Mock clone — create dir without plugin.json
    mockExecFile.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const destDir = args[args.length - 1] as string;
      fs.mkdirSync(destDir, { recursive: true });
      return { stdout: '', stderr: '' };
    });

    const result = await installFromGitHub('https://github.com/user/no-manifest');
    expect(result.success).toBe(false);
    expect(result.error).toContain('No plugin.json found');
  });

  it('fails with invalid manifest (missing id)', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });

    mockExecFile.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const destDir = args[args.length - 1] as string;
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'plugin.json'), JSON.stringify({
        displayName: 'No ID',
        version: '1.0.0',
        generatorType: 'midi',
        main: 'dist/index.js',
      }));
      return { stdout: '', stderr: '' };
    });

    const result = await installFromGitHub('https://github.com/user/no-id');
    expect(result.success).toBe(false);
    expect(result.error).toContain('missing or empty "id"');
  });

  // ─── Successful Install ────────────────────────────────────

  it('installs plugin successfully', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });

    const manifest = {
      id: 'test-plugin',
      displayName: 'Test Plugin',
      version: '1.0.0',
      description: 'A test plugin',
      generatorType: 'midi',
      main: 'dist/index.js',
    };

    mockExecFile.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const destDir = args[args.length - 1] as string;
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'plugin.json'), JSON.stringify(manifest));
      fs.mkdirSync(path.join(destDir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(destDir, 'dist', 'index.js'), '// entry');
      return { stdout: '', stderr: '' };
    });

    const result = await installFromGitHub('https://github.com/user/test-plugin');
    expect(result.success).toBe(true);
    expect(result.pluginId).toBe('test-plugin');
    expect(result.displayName).toBe('Test Plugin');
    expect(result.version).toBe('1.0.0');
    expect(result.requiresRestart).toBe(true);
  });

  it('installs scoped plugin to correct directory', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });

    const manifest = {
      id: '@myorg/my-plugin',
      displayName: 'Scoped Plugin',
      version: '1.0.0',
      description: 'A scoped plugin',
      generatorType: 'audio',
      main: 'dist/index.js',
    };

    mockExecFile.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const destDir = args[args.length - 1] as string;
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'plugin.json'), JSON.stringify(manifest));
      fs.mkdirSync(path.join(destDir, 'dist'));
      fs.writeFileSync(path.join(destDir, 'dist', 'index.js'), '// entry');
      return { stdout: '', stderr: '' };
    });

    const result = await installFromGitHub('https://github.com/myorg/my-plugin');
    expect(result.success).toBe(true);
    expect(result.pluginId).toBe('@myorg/my-plugin');

    // Verify it was placed in the scoped directory
    const expectedDir = path.join(os.tmpdir(), 'sas-test-plugins', '@myorg', 'my-plugin');
    expect(fs.existsSync(expectedDir)).toBe(true);
  });

  it('refuses a repository that has only the source, and leaves nothing behind', async () => {
    mockExecFile.mockResolvedValueOnce({ stdout: 'git version 2.40.0', stderr: '' });
    mockExecFile.mockImplementationOnce(async (_cmd: string, args: string[]) => {
      const destDir = args[args.length - 1] as string;
      fs.mkdirSync(destDir, { recursive: true });
      fs.writeFileSync(path.join(destDir, 'plugin.json'), JSON.stringify({ id: 'only-source', displayName: 'X', version: '1.0.0', description: 'x', generatorType: 'midi', main: 'dist/index.js' }));
      return { stdout: '', stderr: '' };
    });
    const result = await installFromGitHub('https://github.com/user/only-source');
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('no built plugin: "dist/index.js" is missing') });
    expect(fs.existsSync(path.join(os.tmpdir(), 'sas-test-plugins', 'only-source'))).toBe(false);
  });

  // ─── Result Structure ──────────────────────────────────────

  it('always includes requiresRestart in result', async () => {
    const result = await installFromGitHub('invalid-url');
    expect(result.requiresRestart).toBe(true);
  });
});
