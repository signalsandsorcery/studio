/**
 * S-393: the one YAML reader of the goal runner.
 *
 * `js-yaml` 4 is already in sas-app's tree (a runtime dependency of electron-updater and electron-builder, and of
 * eslint), but sas-app does not declare it and ships no types for it, so it is loaded here once and checked at
 * runtime. The JSON schema is used on purpose: only JSON's types (strings, numbers, booleans, null, maps, lists), so
 * `no`, `on` or a date-looking string in a goal stays the string the author wrote.
 */

interface JsYamlModule {
  load: (text: string, opts?: { schema?: unknown; filename?: string }) => unknown;
  JSON_SCHEMA?: unknown;
}

function isJsYamlModule(value: unknown): value is JsYamlModule {
  return typeof value === 'object' && value !== null && typeof (value as { load?: unknown }).load === 'function';
}

let cached: JsYamlModule | null = null;

function jsYaml(): JsYamlModule {
  if (cached) return cached;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const mod: unknown = require('js-yaml');
  if (!isJsYamlModule(mod)) throw new Error('js-yaml is not available (expected a module with load())');
  cached = mod;
  return mod;
}

/** Parse one YAML document with JSON types only. Throws with the file name and position on a syntax error. */
export function loadYaml(text: string, filename?: string): unknown {
  const yaml = jsYaml();
  return yaml.load(text, { schema: yaml.JSON_SCHEMA, ...(filename ? { filename } : {}) });
}
