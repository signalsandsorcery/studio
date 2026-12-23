/**
 * One tool, run from the window: the tool's own answer, or a failure with the reason when it did not run.
 *
 * The desktop app wraps the answer, `{success, result}`, and that `success` only says that the tool ran. The Web app
 * gives the answer as it is. Whoever reads the wrapper as the answer finds no `changes` and takes a refusal for a yes,
 * so the window's code runs its tools through here (`tools-are-run-through-one-door.test.ts`).
 */
import type { ToolAnswer, ToolRun } from '../../shared/types/tool-run';

export async function runTool(name: string, params: Record<string, unknown> = {}): Promise<ToolAnswer> {
  const tools = window.electronAPI?.tools;
  if (!tools) return { success: false, error: 'The app cannot run tools here.' };
  try {
    const run: ToolRun | ToolAnswer | undefined = await tools.execute(name, params);
    const answer = (run as ToolRun | undefined)?.result ?? run;
    return answer ? { ...answer, success: answer.success === true } : { success: false, error: 'The app did not answer.' };
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}
