/**
 * One readiness rule for the workstation.
 *
 * The status pill and every guarded action (Play, scene create, switch, delete, duplicate) read this one answer.
 * Before, the pill and the guard each had their own rule: with the synth presets missing the pill said
 * "All Systems Connected" while every action was refused without a word.
 */

type InstallState = 'checking' | 'installed' | 'not_installed' | 'error';

export interface ReadinessInput {
  synthLoadable: boolean;
  /** True while the synth is still being looked for or installed. */
  synthPending: boolean;
  presets: { status: InstallState; error?: string };
  audioTool: { status: InstallState; error?: string };
  engine: { status: 'checking' | 'running' | 'stopped' | 'error' | 'starting'; error?: string };
}

export interface SystemsNotReady {
  /** Words for the user. */
  reason: string;
  /** True when the system is still starting or being checked, so waiting is the remedy. */
  waiting: boolean;
}

/** The words of a sentence, lower case, without a plural "s": enough to see that one sentence repeats another. */
function wordsOf(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? []).map((word) => word.replace(/s$/, ''));
}

/** Add the cause a status carries, unless it only says the same thing again ("Audio tool not installed"). */
function withDetail(words: string, detail: string | undefined): string {
  const extra = detail?.trim();
  if (!extra) return words;
  const said = new Set(wordsOf(words));
  return wordsOf(extra).every((word) => said.has(word)) ? words : `${words} ${extra}`;
}

function installNotReady(name: string, state: { status: InstallState; error?: string }): SystemsNotReady | null {
  switch (state.status) {
    case 'installed':
      return null;
    case 'checking':
      return { reason: `${name} are still being checked.`, waiting: true };
    case 'not_installed':
      return { reason: withDetail(`${name} are not installed.`, state.error), waiting: false };
    case 'error':
      return { reason: withDetail(`${name} could not be checked.`, state.error), waiting: false };
  }
}

/** Why the workstation cannot act yet, or `null` when it can. The first unmet need wins. */
export function systemsNotReady(input: ReadinessInput): SystemsNotReady | null {
  const { engine } = input;
  if (engine.status === 'checking' || engine.status === 'starting') {
    return { reason: 'The audio engine is still starting.', waiting: true };
  }
  if (engine.status === 'stopped') {
    return { reason: engine.error?.trim() || 'The audio engine is stopped.', waiting: false };
  }
  if (engine.status === 'error') {
    return { reason: engine.error?.trim() || 'The audio engine reported an error.', waiting: false };
  }
  if (!input.synthLoadable) {
    return input.synthPending
      ? { reason: 'The synth is still being set up.', waiting: true }
      : { reason: 'The synth could not be loaded.', waiting: false };
  }
  return installNotReady('The synth presets', input.presets) ?? installNotReady('The audio tools', input.audioTool);
}
