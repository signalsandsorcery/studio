/** Critical project-backed startup wiring, independent of the retired music DB. */
export async function wireRustCoreStartup(): Promise<void> {
  const failures: unknown[] = [];
  try {
    const { wireCoreIntentSink } = await import('./core-intent-sink');
    wireCoreIntentSink();
  } catch (error) { failures.push(error); }
  try {
    const { wireGoalVerification } = await import('./goals/goal-verification-wiring');
    wireGoalVerification();
  } catch (error) { failures.push(error); }
  if (failures.length) {
    throw new AggregateError(failures, 'Rust core startup wiring failed');
  }
}
