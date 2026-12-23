import type { OperationResult } from '../../../shared/types/tool-registry.types';

/** The answer of a tool that changes nothing a musician hears: no error, and no claim that something was done. */
export const nothingHeard = (action: string, why: string): OperationResult => ({
  success: true,
  action,
  message: `Nothing was changed: ${why}`,
  changes: {},
});
