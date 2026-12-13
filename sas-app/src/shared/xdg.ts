/**
 * The XDG base directories on Linux (the XDG Base Directory Specification): a variable counts only when it holds an
 * absolute path; an unset, empty or relative one gives the default below the home. Pure: the caller passes the home
 * and the environment, so a test's values never reach the real ones.
 */
import * as path from 'path';

export type Env = Readonly<Record<string, string | undefined>>;

export type XdgBase = 'XDG_CONFIG_HOME' | 'XDG_DATA_HOME' | 'XDG_STATE_HOME' | 'XDG_CACHE_HOME';

const DEFAULTS: Record<XdgBase, string> = {
  XDG_CONFIG_HOME: '.config',
  XDG_DATA_HOME: '.local/share',
  XDG_STATE_HOME: '.local/state',
  XDG_CACHE_HOME: '.cache',
};

export function xdgBase(name: XdgBase, homeDir: string, env: Env): string {
  const v = env[name];
  if (v && path.posix.isAbsolute(v)) return v;
  return path.posix.join(homeDir, DEFAULTS[name]);
}
