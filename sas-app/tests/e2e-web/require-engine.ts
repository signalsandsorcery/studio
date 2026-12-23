import { DEFAULT_WEB_LAB_URL } from '../e2e-electron/fixtures/web-fixture';

/**
 * Before any Web test: the page under test must play through the real audio engine. Without it the page falls back to a simple synth
 * and its own timer, every sound test passes on those, and the engine's own tests skip themselves without a word.
 * `WEB_STUDIO_SAMPLER=0` says that the page without the engine is meant.
 */
export default async function requireEngine(): Promise<void> {
  const wanted = process.env.WEB_STUDIO_SAMPLER;
  if (wanted === '0') {
    console.warn('These Web tests run WITHOUT the Grimoire engine (WEB_STUDIO_SAMPLER=0). They say nothing about how Studio sounds.');
    return;
  }
  const how = 'Build the page with VITE_STUDIO_SAMPLER=1, put grimoire_web_sampler.wasm, worklet.js and packs.json in its sampler folder, '
    + 'and run with WEB_STUDIO_SAMPLER=1. To test the page without the engine on purpose, run with WEB_STUDIO_SAMPLER=0.';
  if (wanted !== '1') throw new Error(`WEB_STUDIO_SAMPLER is not set, so the tests of the Grimoire engine would skip themselves. ${how}`);
  const page = (process.env.WEB_LAB_URL || DEFAULT_WEB_LAB_URL).trim();
  const url = new URL('sampler/grimoire_web_sampler.wasm', page.endsWith('/') ? page : `${page}/`).href;
  const answer = await fetch(url);
  const start = new Uint8Array(await answer.arrayBuffer()).slice(0, 4);
  // A server may answer a missing file with the app's page and status 200.
  if (!answer.ok || String.fromCharCode(...start) !== '\0asm') throw new Error(`The Grimoire engine is not at ${url} (HTTP ${answer.status}). ${how}`);
}
