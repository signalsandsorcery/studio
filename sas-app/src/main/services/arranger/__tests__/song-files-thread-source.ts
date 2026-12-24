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
      const esbuild = require.resolve('esbuild/bin/esbuild', { paths: [path.resolve(__dirname, '../../../../..')] });
      // On Windows this file stays a script for Node. Elsewhere the installation puts the program itself in its place.
      const [program, first] = process.platform === 'win32' ? [process.execPath, [esbuild]] : [esbuild, []];
      built.set(source, execFileSync(program, [...first, source, '--bundle', '--platform=node', '--format=cjs', '--log-level=error'], { encoding: 'utf8', maxBuffer: 1 << 26 }));
    }
    super(built.get(source)!, { ...options, eval: true });
  }
}

module.exports = { ...threads, Worker: SourceWorker };
