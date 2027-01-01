/**
 * The `sas` command of an AppImage. The Debian package puts `sas` on the PATH; an AppImage is one file that nobody
 * installed, so the file itself is the command when its first word is `sas`:
 *
 *   ./signals-and-sorcery-<version>-x86_64.AppImage sas status
 *
 * or when it is called by that name, through a link that the user makes once:
 *
 *   ln -s ~/Apps/signals-and-sorcery-<version>-x86_64.AppImage ~/.local/bin/sas
 *
 * The command's own program is this one, run as Node. It loads no web content, so it also works where the window may
 * not start (appimage-sandbox-guard.ts), and it needs no display.
 */
import * as path from 'path';

/** What `sas` was asked in this launch, or null when it is no such launch. */
export function appImageCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, argv: readonly string[]): string[] | null {
  if (platform !== 'linux' || !env.APPIMAGE) return null;
  // The AppImage's own launcher puts this in front of the words where the system restricts user namespaces.
  const words = argv.slice(argv[1] === '--no-sandbox' ? 2 : 1);
  // The AppImage runtime says in ARGV0 by what name it was called.
  if (path.posix.basename(env.ARGV0 ?? '') === 'sas') return words;
  return words[0] === 'sas' ? words.slice(1) : null;
}

/**
 * Becomes the command: this process goes on as Node with the command's program, so input, output, signals and the exit
 * code are the command's own. Started beside this one it would be lost: without a display Electron ends this process.
 */
export function becomeAppImageCommand(words: readonly string[], cli = path.join(__dirname, '..', 'cli', 'sas.js'), studio = process.execPath): never {
  const { execve } = process as unknown as { execve(file: string, args: readonly string[], env: NodeJS.ProcessEnv): never };
  return execve.call(process, studio, [studio, cli, ...words], { ...process.env, ELECTRON_RUN_AS_NODE: '1' });
}
