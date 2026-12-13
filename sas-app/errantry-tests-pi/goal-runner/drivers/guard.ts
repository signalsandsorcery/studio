/**
 * S-393: the real-token guard. A driver that spends LLM tokens (claude-code, agent-sdk) refuses to start unless
 * `SAS_GOAL_RUNNER_REAL_TOKENS=1` is set — real-token runs happen only on Steve's word (mgmt's rule, D-185). The
 * check runs before the runner touches the app (no fixture mount, no goal, no run).
 */
export const REAL_TOKENS_ENV = 'SAS_GOAL_RUNNER_REAL_TOKENS';

export class DriverRefusedError extends Error {
  constructor(readonly driver: string, message: string) {
    super(message);
    this.name = 'DriverRefusedError';
  }
}

export function realTokensAllowed(env: NodeJS.ProcessEnv): boolean {
  return env[REAL_TOKENS_ENV] === '1';
}

export function assertRealTokensAllowed(driver: string, env: NodeJS.ProcessEnv): void {
  if (!realTokensAllowed(env)) {
    throw new DriverRefusedError(
      driver,
      `the ${driver} driver spends real LLM tokens and refuses to start without ${REAL_TOKENS_ENV}=1 ` +
        '(real-token runs need Steve\'s word; the replay driver is LLM-less).'
    );
  }
}
