// Native authoring specs launch the real app and Core. Only the disposable native
// runner may do that: a normal profile can be a real workstation with real projects.
// A spec skips unless every condition holds. Keep this the one definition.
const env = process.env;
const ports = [env.SAS_API_PORT, env.SAS_AUDIO_ENGINE_PORT, env.SAS_NATIVE_MCP_PORT].map(Number);

const disposable = env.STUDIO_NATIVE_FLOWS === '1' && env.CI === 'true' &&
  env.E2E_TEST_MODE === 'true' && env.E2E_ISOLATED_DATA === 'true' &&
  env.SAS_REQUIRE_ISOLATED_HOME === '1' && env.SAS_ENGINE_DUMMY_DEVICE === '1' &&
  env.SAS_TRIAL_NO_CPP_PLUGIN_SCAN === '1' &&
  new Set(ports).size === 3 && ports.every(p => Number.isInteger(p) && p > 1024 && p < 65536 && p !== 9998);

export const isolated = disposable && env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN === '1';
/** The same disposable profile, asked by name to find the plug-ins installed on this computer. */
export const isolatedWithPlugins = disposable && env.STUDIO_PLUGIN_FLOWS === '1' && env.SAS_TRIAL_NO_CORE_PLUGIN_SCAN === undefined;
