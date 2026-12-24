import { spawn } from 'node:child_process';
import { once } from 'node:events';

/** Why a test that needs a music site of its own cannot run here, or nothing when it can. */
export const noSongSite = process.env.SONG_SITE_DIR && process.env.SONG_SITE_RUN ? undefined
  : 'This test publishes to a music site that runs on this machine, and that is not part of this source. SONG_SITE_DIR names its folder and SONG_SITE_RUN the command that starts it there.';

/**
 * Starts the music site. Its command prints {"url": …} on its first line and ends when its input does. It takes
 * `Authorization: Bearer <name>` as the sign-in of somebody with that name.
 */
export async function startSongSite(): Promise<{ url: string; close(): Promise<void> }> {
  const [command, ...args] = process.env.SONG_SITE_RUN!.split(' ');
  const site = spawn(command!, args, { cwd: process.env.SONG_SITE_DIR, stdio: ['pipe', 'pipe', 'inherit'] });
  const ended = once(site, 'exit');
  const close = async (): Promise<void> => {
    site.stdin.end();
    const late = setTimeout(() => site.kill(), 5000);
    await ended;
    clearTimeout(late);
  };
  try {
    const line = await Promise.race([
      once(site.stdout, 'data').then(([data]) => String(data)),
      ended.then(([code]) => { throw new Error(`The music site ended at once (${code}).`); }),
      new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('The music site did not start within 20 seconds.')), 20_000).unref(); }),
    ]);
    return { url: (JSON.parse(line) as { url: string }).url, close };
  } catch (error) {
    site.kill();
    throw error;
  }
}
