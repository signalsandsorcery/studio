/**
 * UIOrchestrator workflow handler.
 *
 * `workflow:completed` is the final event a composite tool emits, AFTER
 * all child events have already passed through the bus. The orchestrator
 * uses it to show one summary toast instead of N per-child toasts.
 *
 * Per-child events still run through their own handlers and update the
 * UI granularly; the workflow handler is purely a summary nudge.
 */

import type { Handler } from '../types';

export const handleWorkflowCompleted: Handler<'workflow:completed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  if (!event.payload.success) {
    ctx.toast({
      type: 'error',
      title: `${event.payload.workflow} failed`,
      message: event.payload.summary,
    });
    return;
  }
  ctx.toast({
    type: 'success',
    title: event.payload.workflow,
    message: event.payload.summary,
  });
};
