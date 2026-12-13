/**
 * S-880 P10b (D-653/D-684): the app runs one engine, the Rust core. There is no engine selector: no mode, no
 * environment variable, no stored setting. The retired electron-store keys (`experimental.engineImpl`,
 * `experimental.engineImplCheckedAt`) stay on disk untouched and are never read (plan section 0.2, leave-and-ignore).
 *
 * What is left here is the boot notice that `engine:capabilities` serves and the UI toasts once.
 */

/** The one engine kind every boot starts. */
export const ENGINE_KIND = 'core' as const;

/** A notice about the engine start, for the UI toast and `engine:capabilities`. */
export interface EngineBootNotice {
  title: string;
  message: string;
}

let bootNotice: EngineBootNotice | null = null;
let bootNoticeToasted = false;

export function setEngineBootNotice(notice: EngineBootNotice): void {
  bootNotice = notice;
  bootNoticeToasted = false;
}

/**
 * S-481 N8: the notice for the UI toast, ONCE per boot (a re-created window, e.g. macOS `activate`, does not toast it
 * again). engine:capabilities keeps serving it through peekEngineBootNotice().
 */
export function takeEngineBootNoticeForToast(): EngineBootNotice | null {
  if (!bootNotice || bootNoticeToasted) return null;
  bootNoticeToasted = true;
  return bootNotice;
}

export function peekEngineBootNotice(): EngineBootNotice | null {
  return bootNotice;
}

/** Test seam. */
export function _resetEngineBootNoticeForTests(): void {
  bootNotice = null;
  bootNoticeToasted = false;
}
