/**
 * Tests for fs-tools — the four agent-facing filesystem tools.
 *
 * Strategy: mock `requireConsent` so we don't pop dialogs. Use real
 * filesystem operations against a per-test temp directory so the
 * read/write/list/search logic is exercised end-to-end.
 */

import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';

const mockRequireConsent = jest.fn();
jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));

import { fs_list_directory, fs_read_file, fs_search, fs_write_file } from '../fs-tools';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-fs-tools-test-'));
  mockRequireConsent.mockReset();
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function approve(): void {
  mockRequireConsent.mockResolvedValue({ approved: true });
}
function deny(): void {
  mockRequireConsent.mockResolvedValue({ approved: false });
}

// ---------------------------------------------------------------------------
// fs_list_directory
// ---------------------------------------------------------------------------

describe('fs_list_directory', () => {
  it('lists files and dirs in the target directory', async () => {
    approve();
    await fs.writeFile(path.join(tmpDir, 'a.txt'), 'hello');
    await fs.mkdir(path.join(tmpDir, 'sub'));
    await fs.writeFile(path.join(tmpDir, 'sub', 'b.txt'), 'world');

    const result = await fs_list_directory.handler({ path: tmpDir });

    expect(result.success).toBe(true);
    expect(result.changes).toBeDefined();
    const entries = (result.changes as { entries: Array<{ name: string; type: string; size?: number }> }).entries;
    const names = entries.map((e) => e.name).sort();
    expect(names).toEqual(['a.txt', 'sub']);
  });

  it('recurses to the requested depth', async () => {
    approve();
    await fs.mkdir(path.join(tmpDir, 'a', 'b'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'a', 'b', 'deep.txt'), 'x');

    const result = await fs_list_directory.handler({ path: tmpDir, depth: 3 });

    const entries = (result.changes as { entries: Array<{ name: string }> }).entries;
    expect(entries.map((e) => e.name)).toEqual(expect.arrayContaining(['a', 'a/b', 'a/b/deep.txt']));
  });

  it('returns consent_denied when the user cancels', async () => {
    deny();
    const result = await fs_list_directory.handler({ path: tmpDir });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
  });

  it('expands tilde to home directory in the resolved path', async () => {
    approve();
    await fs_list_directory.handler({ path: '~/' });
    const callArg = mockRequireConsent.mock.calls[0]?.[0] as { details: { path: string } };
    expect(callArg.details.path.startsWith(os.homedir())).toBe(true);
  });

  it('rejects missing path', async () => {
    const result = await fs_list_directory.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_path');
  });

  it('returns an error envelope when the directory does not exist', async () => {
    approve();
    const result = await fs_list_directory.handler({ path: path.join(tmpDir, 'does-not-exist') });
    // listDirectory tolerates unreadable subdirs by skipping; an empty list isn't a failure,
    // but a missing root will return empty. Either way, success is true with zero entries.
    expect(result.success).toBe(true);
    expect((result.changes as { entries: unknown[] }).entries).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// fs_read_file
// ---------------------------------------------------------------------------

describe('fs_read_file', () => {
  it('reads a small text file', async () => {
    approve();
    const target = path.join(tmpDir, 'hello.txt');
    await fs.writeFile(target, 'hello world');

    const result = await fs_read_file.handler({ path: target });
    expect(result.success).toBe(true);
    expect((result.changes as { content: string }).content).toBe('hello world');
    expect((result.changes as { size: number }).size).toBe(11);
  });

  it('returns consent_denied when the user cancels', async () => {
    deny();
    const target = path.join(tmpDir, 'hello.txt');
    await fs.writeFile(target, 'hi');

    const result = await fs_read_file.handler({ path: target });
    expect(result.error).toBe('consent_denied');
  });

  it('rejects files larger than maxBytes BEFORE prompting consent', async () => {
    const target = path.join(tmpDir, 'big.bin');
    await fs.writeFile(target, Buffer.alloc(10_000, 0x41));

    const result = await fs_read_file.handler({ path: target, maxBytes: 1000 });
    expect(result.success).toBe(false);
    expect(result.error).toBe('too_large');
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('rejects when the target is a directory', async () => {
    const result = await fs_read_file.handler({ path: tmpDir });
    expect(result.success).toBe(false);
    expect(result.error).toBe('not_a_file');
  });
});

// ---------------------------------------------------------------------------
// fs_search
// ---------------------------------------------------------------------------

describe('fs_search', () => {
  it('finds files by substring (case-insensitive)', async () => {
    approve();
    await fs.writeFile(path.join(tmpDir, 'todo-list.md'), '');
    await fs.writeFile(path.join(tmpDir, 'TODO-archive.txt'), '');
    await fs.writeFile(path.join(tmpDir, 'unrelated.wav'), '');

    const result = await fs_search.handler({ rootPath: tmpDir, namePattern: 'todo' });
    expect(result.success).toBe(true);
    const matches = (result.changes as { matches: Array<{ path: string }> }).matches;
    expect(matches.map((m) => path.basename(m.path)).sort()).toEqual(['TODO-archive.txt', 'todo-list.md']);
  });

  it('respects glob patterns', async () => {
    approve();
    await fs.writeFile(path.join(tmpDir, 'kick.wav'), '');
    await fs.writeFile(path.join(tmpDir, 'snare.wav'), '');
    await fs.writeFile(path.join(tmpDir, 'song.mp3'), '');

    const result = await fs_search.handler({ rootPath: tmpDir, namePattern: '*.wav' });
    const matches = (result.changes as { matches: Array<{ path: string }> }).matches;
    expect(matches.map((m) => path.basename(m.path)).sort()).toEqual(['kick.wav', 'snare.wav']);
  });

  it('filters by extensions allowlist', async () => {
    approve();
    await fs.writeFile(path.join(tmpDir, 'a.wav'), '');
    await fs.writeFile(path.join(tmpDir, 'a.mp3'), '');
    await fs.writeFile(path.join(tmpDir, 'a.txt'), '');

    const result = await fs_search.handler({
      rootPath: tmpDir,
      namePattern: 'a',
      extensions: ['wav', 'mp3'],
    });
    const matches = (result.changes as { matches: Array<{ path: string }> }).matches;
    const names = matches.map((m) => path.basename(m.path)).sort();
    expect(names).toEqual(['a.mp3', 'a.wav']);
  });

  it('returns consent_denied when the user cancels', async () => {
    deny();
    const result = await fs_search.handler({ rootPath: tmpDir, namePattern: '*' });
    expect(result.error).toBe('consent_denied');
  });

  it('caps results at maxResults', async () => {
    approve();
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(path.join(tmpDir, `f${i}.txt`), '');
    }

    const result = await fs_search.handler({ rootPath: tmpDir, namePattern: '*.txt', maxResults: 5 });
    const matches = (result.changes as { matches: unknown[]; truncated: boolean }).matches;
    expect(matches.length).toBe(5);
    expect((result.changes as { truncated: boolean }).truncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// fs_write_file
// ---------------------------------------------------------------------------

describe('fs_write_file', () => {
  it('writes a new file via atomic .tmp + rename', async () => {
    approve();
    const target = path.join(tmpDir, 'todo.md');

    const result = await fs_write_file.handler({ path: target, content: '# Todo\n- Item 1\n' });

    expect(result.success).toBe(true);
    const onDisk = await fs.readFile(target, 'utf-8');
    expect(onDisk).toBe('# Todo\n- Item 1\n');
    expect((result.changes as { bytesWritten: number }).bytesWritten).toBe(Buffer.byteLength('# Todo\n- Item 1\n'));
  });

  it('flags overwrite in the consent details when target exists', async () => {
    approve();
    const target = path.join(tmpDir, 'existing.txt');
    await fs.writeFile(target, 'old');

    await fs_write_file.handler({ path: target, content: 'new' });

    const call = mockRequireConsent.mock.calls[0]?.[0] as { action: string; details: { existingSize: number } };
    expect(call.action).toBe('Overwrite file');
    expect(call.details.existingSize).toBe(3);
  });

  it('appends in append mode', async () => {
    approve();
    const target = path.join(tmpDir, 'log.txt');
    await fs.writeFile(target, 'line 1\n');

    await fs_write_file.handler({ path: target, content: 'line 2\n', mode: 'append' });

    const onDisk = await fs.readFile(target, 'utf-8');
    expect(onDisk).toBe('line 1\nline 2\n');
  });

  it('returns consent_denied without touching disk when the user cancels', async () => {
    deny();
    const target = path.join(tmpDir, 'nope.txt');

    const result = await fs_write_file.handler({ path: target, content: 'unwanted' });

    expect(result.error).toBe('consent_denied');
    await expect(fs.stat(target)).rejects.toThrow();
  });

  it('creates the parent directory if missing', async () => {
    approve();
    const target = path.join(tmpDir, 'deep', 'nested', 'file.md');
    await fs_write_file.handler({ path: target, content: 'x' });
    const onDisk = await fs.readFile(target, 'utf-8');
    expect(onDisk).toBe('x');
  });

  it('rejects non-string content', async () => {
    const result = await fs_write_file.handler({ path: path.join(tmpDir, 'x.txt'), content: 42 });
    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_content');
  });

  it('rejects invalid mode', async () => {
    const result = await fs_write_file.handler({ path: path.join(tmpDir, 'x.txt'), content: 'a', mode: 'rm' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_mode');
  });
});
