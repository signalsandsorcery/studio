/**
 * The server in front of the Web app answers as the production gateway does.
 *
 * The gateway serves the built app from one route, GET /studio and GET /studio/<path>:
 *   1. a path that names a file of the app gets that file;
 *   2. every other path gets index.html with status 200 (no slash, a deep link, a missing file of any type, a path
 *      that decodes to outside the app's folder). It never answers 404 there, and it does not look at Accept;
 *   3. every response carries Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy:
 *      credentialless, so the page is cross-origin isolated;
 *   4. a .wasm file has the type application/wasm.
 *
 * Locally, scripts/studio-gateway-mirror.js makes `vite preview` do the same. Run these cases against the preview
 * (WEB_LAB_URL unset) and against a deployed gateway (WEB_LAB_URL=https://<host>/studio/): both must pass.
 *
 * Differences the preview does NOT mirror, and what each could hide:
 *   - Caching. The gateway sends an ETag and Last-Modified and no Cache-Control, so a browser may reuse a file for
 *     a while after a deploy (a new engine with an old worklet.js, for one). The preview says no-cache.
 *   - HEAD. The gateway's route is GET only (HEAD is 405); the preview answers HEAD.
 *   - Compression. The gateway gzip-encodes only .wasm; the preview compresses what it likes.
 *   - Types of other files come from each server's own table (.wav is audio/x-wav on the gateway).
 *   - /s/_/config.json is a real route on the gateway; the preview answers {} when STUDIO_E2E_GUEST=1.
 *   - /v1/*, /sign-in and /arranger do not exist on the preview. A suite must mock what it calls.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';

const ISOLATION: Record<string, string> = {
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-embedder-policy': 'credentialless',
};

/** The app's base URL with its slash ('http://host/studio/') and without it. */
function baseOf(webLabUrl: string): { withSlash: string; bare: string } {
  const url = new URL(webLabUrl);
  const path = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  return { withSlash: `${url.origin}${path}`, bare: `${url.origin}${path.slice(0, -1)}` };
}

function expectIsolated(headers: Record<string, string>, what: string): void {
  for (const [name, value] of Object.entries(ISOLATION)) expect(headers[name], `${what}: ${name}`).toBe(value);
}

test.describe('gateway parity @web', () => {
  test('the page and /studio without the slash are the same document, status 200, isolated', async ({ request, webLabUrl }) => {
    const { withSlash, bare } = baseOf(webLabUrl);
    const page = await request.get(withSlash, { maxRedirects: 0 });
    expect(page.status()).toBe(200);
    expect(page.headers()['content-type']).toContain('text/html');
    expectIsolated(page.headers(), withSlash);

    const noSlash = await request.get(bare, { maxRedirects: 0 });
    expect(noSlash.status(), 'the gateway sends the page, not a redirect and not 404').toBe(200);
    expect(await noSlash.text()).toBe(await page.text());
    expectIsolated(noSlash.headers(), bare);
  });

  test('a path that names no file is the page with status 200, whatever its type and whatever Accept says', async ({ request, webLabUrl }) => {
    const { withSlash } = baseOf(webLabUrl);
    const index = await (await request.get(withSlash)).text();
    const cases: Array<[string, string | undefined]> = [
      ['some/deep/link', undefined],
      ['sampler/no-such-engine.wasm', 'application/wasm'],
      ['assets/no-such-chunk.js', '*/*'],
      ['sampler/no-such-pack.json', 'application/json'],
      ['..%2f..%2fetc%2fpasswd', undefined],
    ];
    for (const [path, accept] of cases) {
      const res = await request.get(withSlash + path, { maxRedirects: 0, headers: accept ? { accept } : {} });
      expect(res.status(), path).toBe(200);
      expect(res.headers()['content-type'], path).toContain('text/html');
      expect(await res.text(), path).toBe(index);
      expectIsolated(res.headers(), path);
    }
  });

  test('a built script is served as a script, isolated', async ({ request, webLabUrl }) => {
    const { withSlash } = baseOf(webLabUrl);
    const origin = new URL(withSlash).origin;
    const index = await (await request.get(withSlash)).text();
    const script = /<script[^>]+src="([^"]+\.js)"/.exec(index)?.[1];
    expect(script, 'index.html names its entry script').toBeTruthy();
    const res = await request.get(new URL(String(script), withSlash).toString());
    expect(new URL(res.url()).origin).toBe(origin);
    expect(res.status()).toBe(200);
    expect(res.headers()['content-type']).toMatch(/javascript/);
    expectIsolated(res.headers(), String(script));
  });

  test('the page is cross-origin isolated, except on WebKit: it does not honour COEP credentialless, so the headers are sent and the page is not isolated', async ({ page, request, webLabUrl, browserName }) => {
    const { withSlash } = baseOf(webLabUrl);
    expectIsolated((await request.get(withSlash)).headers(), withSlash);
    const state = await page.evaluate(() => ({
      isolated: window.crossOriginIsolated,
      sharedMemory: typeof SharedArrayBuffer,
    }));
    // A platform boundary, not a fault: nothing in the page, the worklet or the engine uses shared memory. The day
    // WebKit honours `credentialless` this case goes red there: take 'webkit' out of the list.
    const notIsolatedDespiteTheHeaders = ['webkit'];
    expect(state).toEqual(notIsolatedDespiteTheHeaders.includes(browserName)
      ? { isolated: false, sharedMemory: 'undefined' }
      : { isolated: true, sharedMemory: 'function' });
  });

  test('the engine and its worklet have the types a browser needs', async ({ request, webLabUrl }) => {
    test.skip(process.env.WEB_STUDIO_SAMPLER !== '1', 'Requires the Grimoire Web build');
    const { withSlash } = baseOf(webLabUrl);
    const engine = await request.get(`${withSlash}sampler/grimoire_web_sampler.wasm`);
    expect(engine.status()).toBe(200);
    expect(engine.headers()['content-type']).toContain('application/wasm'); // compileStreaming refuses any other
    expect((await engine.body()).subarray(0, 4).toString('latin1')).toBe('\u0000asm');
    expectIsolated(engine.headers(), 'engine');
    const worklet = await request.get(`${withSlash}sampler/worklet.js`);
    expect(worklet.status()).toBe(200);
    expect(worklet.headers()['content-type']).toMatch(/javascript/); // a worklet module must be a script by type
    expectIsolated(worklet.headers(), 'worklet');
  });
});
