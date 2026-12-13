/**
 * #613 (mac-a's ruling b, dev-only, never packaged): the lab plugin root the running LAB core was started with
 * (`--plugin-root`, from SAS_LAB_PLUGIN_ROOT after engine-profile.ts `labPluginHostingFromEnv` admitted it). Set by
 * AudioEngineManager at each start; read by SurgeManager, which then looks for Surge XT only there (a lab never reads
 * the machine's plugin folders), so a fake "Surge XT" bundle in the lab can stand in for the real one.
 */
let admitted: string | null = null;

/** AudioEngineManager: the root its lab core was started with, or null (a production core, no lab hosting). */
export function setActiveLabPluginRoot(root: string | null): void {
  admitted = root;
}

/** The lab plugin root, or null. A packaged app never has one, whatever was set. */
export function activeLabPluginRoot(packaged: boolean): string | null {
  return packaged ? null : admitted;
}
