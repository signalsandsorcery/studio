/**
 * Why the account's AI service refused. Whoever refuses throws this with a code, and whoever reacts looks at the code:
 * the words are for people and may change.
 */
import { PluginError } from '../../shared/types/plugin-sdk.types';

export type AiRefusal = 'SIGNED_OUT' | 'DAILY_LIMIT' | 'MONTHLY_LIMIT' | 'LIMIT';

export class AiServiceError extends Error {
  constructor(readonly code: AiRefusal, message: string) {
    super(message);
    this.name = 'AiServiceError';
  }
}

export const neverSignedIn = (): AiServiceError => new AiServiceError('SIGNED_OUT', 'No authentication token available. Please log in.');
export const signInExpired = (): AiServiceError => new AiServiceError('SIGNED_OUT', 'Authentication expired. Please log in again.');

const USED_UP = { DAILY_LIMIT: 'Daily token quota exceeded. It starts again at midnight UTC.', MONTHLY_LIMIT: 'Monthly token quota exceeded.', LIMIT: null };

/** What is used up, from the service's answer (`detail` of a 429). Its own sentence names the plan and when it starts again. */
export function limitReached(detail: unknown, otherwise = 'Token limit exceeded. Please try again later.'): AiServiceError {
  const { error, message } = (detail && typeof detail === 'object' ? detail : {}) as { error?: unknown; message?: unknown };
  const code = /^daily_/.test(String(error)) ? 'DAILY_LIMIT' : /^monthly_/.test(String(error)) ? 'MONTHLY_LIMIT' : 'LIMIT';
  return new AiServiceError(code, typeof message === 'string' && message ? message : USED_UP[code] ?? otherwise);
}

export const refusalOf = (error: unknown): AiRefusal | null => (error instanceof AiServiceError ? error.code : null);
/** Whether somebody has to sign in first, also where a panel's host has already said so in its own way. */
export const isSignedOut = (error: unknown): boolean => refusalOf(error) === 'SIGNED_OUT' || (error instanceof PluginError && error.code === 'NOT_AUTHENTICATED');

/** The same for a panel, which gets a PluginError; `what` begins the words of everything that is no refusal. */
export function panelErrorOf(error: unknown, what: string): PluginError {
  const message = error instanceof Error ? error.message : String(error);
  const refusal = refusalOf(error);
  if (refusal === 'SIGNED_OUT') return new PluginError('NOT_AUTHENTICATED', message);
  if (refusal) return new PluginError('LLM_BUDGET_EXCEEDED', message);
  return new PluginError('LLM_UNAVAILABLE', `${what}: ${message}`);
}
