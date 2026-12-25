import * as fs from 'fs';
import { retryOnBusy } from '../../shared/retry-fs';

/**
 * Removes files that were only needed on the way to a finished one. On Windows another program (a virus scanner reads
 * every new file) can hold one: it is waited for, and a file that stays held is no reason to lose the finished work.
 * Answers the files that are still there.
 */
export async function clearAway(files: Iterable<string>): Promise<string[]> {
  const left: string[] = [];
  for (const file of files) {
    try {
      await retryOnBusy(() => fs.rmSync(file, { recursive: true, force: true }));
    } catch {
      left.push(file);
    }
  }
  return left;
}
