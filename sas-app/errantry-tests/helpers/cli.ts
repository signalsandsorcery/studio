import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Resolves the absolute path to the `sas` CLI binary so we can pass it via
 * cwd or PATH-extension to the agent's bash subprocess. Looks first at
 * `which sas` (npm link / installed globally), then falls back to the local
 * dist build resolved against process.cwd() — Playwright always runs from
 * the sas-app root, so this is stable.
 */
export function resolveSasBinary(): string {
  const which = spawnSync('which', ['sas'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim();
  }
  const local = resolve(process.cwd(), 'dist/cli/sas.js');
  if (existsSync(local)) return local;
  throw new Error(
    'sas CLI binary not found. Run `npm run build:cli` (or `npm link`) before invoking the Errantry suite.',
  );
}

/**
 * The system prompt every Errantry scenario in this suite uses. Centralized
 * so we can A/B test prompt variations without editing every spec.
 */
export const SAS_SYSTEM_PROMPT = [
  'You are testing a CLI tool you have never used before.',
  'A binary called "sas" is available on PATH.',
  'You may use --help, error messages, and any discovery facility the CLI exposes.',
  'You have NO other documentation. Read error messages carefully — they often suggest the next step.',
  'Run one bash command per tool call. Keep commands short.',
  'When the goal is satisfied or you are confident no further action is possible, respond without calling a tool.',
].join('\n');

/**
 * Default fixture name used by every scenario in the suite. The bridge's
 * onFixtureMount resolves this against ERRANTRY_FIXTURES_DIR.
 */
export const DEFAULT_FIXTURE = 'blank-project';
