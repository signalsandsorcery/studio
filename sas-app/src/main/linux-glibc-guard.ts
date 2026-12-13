/**
 * #579 (Steve, D-872: "if the user does not met the system requirements we inform them why something isn't working"):
 * Linux needs the GNU C library (glibc) 2.34 or newer, Ubuntu 22.04's generation. The bundled engine, plugin host and
 * tools are built against it, so on an older system they fail to load with a loader error nobody can act on.
 *
 * The .deb declares `libc6 (>= 2.34)`, so the package manager refuses it on an older system. The AppImage has no such
 * gate, and Electron itself starts on older glibc, so without this check the app would open and then fail when the
 * engine cannot start. This guard runs early in the main process and refuses with the requirement and the remedy.
 */

/** The floor: the .deb's `libc6 (>= …)` dependency (a test keeps them equal) and the natives' newest GLIBC_ symbol. */
export const LINUX_GLIBC_FLOOR = '2.34';

/** The refusal for a Linux system whose glibc is older than the floor. */
export function glibcRefusalMessage(found: string): string {
  return (
    `Signals & Sorcery needs Ubuntu 22.04 or newer, or another Linux with the GNU C library (glibc) ${LINUX_GLIBC_FLOOR} ` +
    `or newer. This system has glibc ${found}, so the app's audio engine can't run here. Update the system to a newer ` +
    'release, then start Signals & Sorcery again.'
  );
}

/** `a < b` for dotted numeric versions ("2.31" < "2.34"); a part that is not a number compares as 0. */
function versionBelow(a: string, b: string): boolean {
  const pa = a.split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

/** The glibc this process runs on (Node's report header), or null where there is none to report (not glibc). */
export function runtimeGlibcVersion(): string | null {
  try {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined;
    const version = report?.header?.glibcVersionRuntime;
    return typeof version === 'string' && /^\d+(\.\d+)+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/**
 * The refusal on Linux with a glibc older than the floor; otherwise null. An unknown version is not a refusal (no
 * false refusals: the engine's own start errors still report then).
 */
export function linuxGlibcRefusal(platform: NodeJS.Platform, version: () => string | null = runtimeGlibcVersion): string | null {
  if (platform !== 'linux') return null;
  const found = version();
  if (found === null) return null;
  return versionBelow(found, LINUX_GLIBC_FLOOR) ? glibcRefusalMessage(found) : null;
}
