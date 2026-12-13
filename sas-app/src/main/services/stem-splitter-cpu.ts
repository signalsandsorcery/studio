/**
 * #267: the x86-64 stem splitter is built for x86-64-v3 (AVX2 + FMA and the rest of that level, Eigen's own kernels:
 * Linux `-march=x86-64-v3`, Windows `/arch:AVX2`). On an older processor it would stop on an illegal instruction, so
 * the app checks the CPU first and refuses the split with a clear message (no silent slow path).
 *
 * The one check on every platform (mac-a's ruling): the bundled audio tool's `cpu` command, which is built for the
 * baseline target (no AVX2) and so answers on any CPU: `{"type":"cpu","success":true,"x86_64_v3":bool,...}`.
 * macOS arm64 has no such requirement and is never checked.
 */
import { execFile, execFileSync } from 'child_process';
import { AudioToolInstallerService } from './audio-tool-installer';

export const CPU_REFUSAL =
  "Stem splitting needs a processor with AVX2 and FMA (Intel Haswell, AMD Excavator or newer, from about 2013). This computer's processor doesn't have them, so Signals & Sorcery can't split stems here.";

const CPU_OPTIONS = { encoding: 'utf8' as const, timeout: 10_000, windowsHide: true };

/** The audio tool's `cpu` reply (its stdout), or throws. */
function askAudioTool(): string {
  return execFileSync(AudioToolInstallerService.getBinaryPath(), ['cpu'], CPU_OPTIONS);
}

/** The audio tool's `cpu` reply, without blocking the main thread; rejects when it can't answer. */
function askAudioToolAsync(): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      execFile(AudioToolInstallerService.getBinaryPath(), ['cpu'], CPU_OPTIONS, (err, stdout) =>
        err ? reject(err) : resolve(stdout)
      );
    } catch (err) {
      reject(err);
    }
  });
}

/** The decision from the tool's reply (null: it could not answer, which is not a refusal). */
function decide(reply: string | null): string | null {
  if (reply === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.trim());
  } catch {
    return null;
  }
  const r = parsed as { type?: unknown; success?: unknown; x86_64_v3?: unknown };
  if (r?.type !== 'cpu' || r.success !== true || typeof r.x86_64_v3 !== 'boolean') return null;
  return r.x86_64_v3 ? null : CPU_REFUSAL;
}

const checked = (platform: NodeJS.Platform, arch: string): boolean =>
  arch === 'x64' && (platform === 'linux' || platform === 'win32');

/**
 * Why the stem splitter cannot run on this machine, or null when it can. Only x86-64 Linux and Windows have a CPU
 * requirement. A tool that can't answer (missing, failed, an unparseable reply) is not a refusal: the splitter is then
 * tried as before.
 */
export function stemSplitterCpuProblem(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  runCpu: () => string = askAudioTool
): string | null {
  if (!checked(platform, arch)) return null;
  let reply: string | null;
  try {
    reply = runCpu();
  } catch {
    reply = null;
  }
  return decide(reply);
}

let once: Promise<string | null> | null = null;

/**
 * {@link stemSplitterCpuProblem} for the app: asked once per process (the processor does not change), without
 * blocking the main thread (the tool runs asynchronously). Never rejects.
 */
export function stemSplitterCpuProblemOnce(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  runCpu: () => Promise<string> = askAudioToolAsync
): Promise<string | null> {
  if (!checked(platform, arch)) return Promise.resolve(null);
  once ??= runCpu().then(
    (reply) => decide(reply),
    () => decide(null)
  );
  return once;
}

/** Test seam: forget the once-per-process answer. */
export function _resetStemSplitterCpuForTests(): void {
  once = null;
}
