/**
 * A test runs the source, a thread needs built files: this `Worker` builds the thread's file first, and is a real thread.
 * Use: jest.mock('worker_threads', () => jest.requireActual('…/song-files-thread-source'))
 */
import { execFileSync } from 'child_process';
import * as path from 'path';
import type { WorkerOptions } from 'worker_threads';

const threads = jest.requireActual<typeof import('worker_threads')>('worker_threads');
const built = new Map<string, string>();
class SourceWorker extends threads.Worker {
  constructor(file: string, options: WorkerOptions) {
    const source = file.replace(/\.js$/, '.ts');
    if (!built.has(source)) {
      // On Windows `bin/esbuild` is a script, which the system does not start.
      const program = process.platform === 'win32' ? `@esbuild/win32-${process.arch}/esbuild.exe` : 'esbuild/bin/esbuild';
      const esbuild = require.resolve(program, { paths: [path.resolve(__dirname, '../../../../..')] });
      built.set(source, execFileSync(esbuild, [source, '--bundle', '--platform=node', '--format=cjs', '--log-level=error'], { encoding: 'utf8', maxBuffer: 1 << 26 }));
    }
    super(built.get(source)!, { ...options, eval: true });
  }
}

module.exports = { ...threads, Worker: SourceWorker };
