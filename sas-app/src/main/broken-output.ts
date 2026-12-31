type Output = { on(event: 'error', listener: (error: Error) => void): unknown };

/**
 * What Studio prints goes to the program that started it, and that program can end first. Each line then fails, a
 * failed line is an uncaught exception, and the handler of those prints a line: without end, on a whole processor, and
 * Studio never quits. A line that nobody reads is dropped. The log file has it all the same.
 */
export function outliveBrokenOutput(outputs: readonly (Output | undefined)[] = [process.stdout, process.stderr]): void {
  for (const output of outputs) output?.on('error', () => undefined);
}
