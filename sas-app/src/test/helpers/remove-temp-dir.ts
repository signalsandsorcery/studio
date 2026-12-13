/**
 * Remove a test's temp dir the way macOS does.
 *
 * macOS and Linux delete a file while another handle still holds it open; Windows refuses (EPERM /
 * EBUSY / ENOTEMPTY) until the last handle closes: a background read the test did not await, or
 * Defender scanning a freshly written WAV or asar. A test must not fail over its own cleanup there,
 * so on win32 a refused delete is finished in the background once the handle lets go. Everywhere
 * else this is plain `fs.rmSync`, and a failure still throws.
 */
import * as fs from 'fs';

export function removeTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    if (process.platform !== 'win32') throw err;
    void fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }).catch(() => undefined);
  }
}
