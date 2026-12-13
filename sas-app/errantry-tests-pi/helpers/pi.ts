/**
 * Shared constants for PI suite specs.
 *
 * Lives separately from playwright-ext.ts so specs can pull just the
 * constants they need without dragging the fixture module + its Playwright
 * import surface into the file.
 */

/**
 * Default fixture name used by every scenario. The bridge's onFixtureMount
 * (src/main/index.ts) treats `'blank'` as a magic name that synthesizes a
 * fresh, empty project programmatically — no .sasproj file required.
 */
export const DEFAULT_FIXTURE = 'blank';

/**
 * The chat-plugin's internal system prompt (DEFAULT_SYSTEM_PROMPT in
 * sas-chat-plugin/src/constants.ts) governs PI's behavior — we do NOT
 * override it from tests. The chat-plugin IS the agent under test; its
 * production prompt is what users actually experience, so that is what
 * we measure.
 *
 * If you find yourself wanting to inject a custom system prompt, you are
 * probably trying to measure CLI agent friction — use the CLI suite for
 * that (errantry-tests/).
 */
