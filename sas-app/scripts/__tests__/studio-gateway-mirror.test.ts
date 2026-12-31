/**
 * @jest-environment node
 *
 * The local preview server answers for /studio as the production gateway does (scripts/studio-gateway-mirror.js):
 * the isolation headers on every response, and index.html for every path that names no file. The middleware is
 * driven through a real HTTP server, with a stand-in for Vite's own static serving behind it.
 */
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';

type Next = () => void;
type Middleware = (req: http.IncomingMessage, res: http.ServerResponse, next: Next) => void;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const mirror = require('../studio-gateway-mirror') as {
  STUDIO_ISOLATION_HEADERS: Record<string, string>;
  normalBase(base: string): string;
  resolveStudioRequest(root: string, base: string, pathname: string): 'outside' | 'file' | 'index';
  studioGatewayMirror(options: { root: string; base: string }): Middleware;
  studioGatewayMirrorPlugin(): { name: string; configurePreviewServer(server: unknown): void };
};

const INDEX = '<!doctype html><title>studio</title>';
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };

let root = '';
let outside = '';
let server: http.Server;
let port = 0;

/** A static server behind the mirror, reduced: a file under the base by its name, or 404. It has no fallback and no
 * index page of its own, so every page in these cases comes from the mirror's rewrite. */
function staticBehind(base: string): Middleware {
  return (req, res) => {
    let pathname = '';
    try {
      pathname = decodeURIComponent(String(req.url).split('?')[0]);
    } catch {
      pathname = '';
    }
    const relative = pathname.slice(base.length);
    const file = path.join(root, relative);
    if (!pathname.startsWith(base) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    res.end(fs.readFileSync(file));
  };
}

function get(url: string, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    // The path goes out as written: a URL parser would fold "/studio/../x" before it left.
    const req = http.request({ host: '127.0.0.1', port, path: url, method }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-mirror-'));
  root = path.join(scratch, 'dist');
  outside = path.join(scratch, 'secret.txt');
  fs.mkdirSync(path.join(root, 'sampler'), { recursive: true });
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), INDEX);
  fs.writeFileSync(path.join(root, 'assets', 'app.js'), 'export {};');
  fs.writeFileSync(path.join(root, 'sampler', 'engine.wasm'), Buffer.from([0, 97, 115, 109]));
  fs.writeFileSync(outside, 'not part of the app');
  const handle = mirror.studioGatewayMirror({ root, base: '/studio/' });
  const behind = staticBehind('/studio/');
  server = http.createServer((req, res) => handle(req, res, () => behind(req, res, () => undefined)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

function expectIsolated(headers: http.IncomingHttpHeaders): void {
  expect(headers['cross-origin-opener-policy']).toBe('same-origin');
  expect(headers['cross-origin-embedder-policy']).toBe('credentialless');
}

describe('the preview server mirrors the gateway for /studio', () => {
  it('sends the gateway\'s two isolation headers, and only those two', () => {
    expect(mirror.STUDIO_ISOLATION_HEADERS).toEqual({
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    });
  });

  it('sends a policy that is only reported when a run gives its text', async () => {
    expect((await get('/studio/')).headers).not.toHaveProperty('content-security-policy-report-only');
    process.env.STUDIO_REPORTED_POLICY = "default-src 'self'";
    try {
      for (const url of ['/studio/', '/studio/assets/missing.js']) expect((await get(url)).headers['content-security-policy-report-only']).toBe("default-src 'self'");
    } finally { delete process.env.STUDIO_REPORTED_POLICY; }
  });

  it.each([
    ['/studio/', 'the app\'s page'],
    ['/studio', 'no trailing slash: the page, not a redirect and not 404'],
    ['/studio?project=1', 'no trailing slash, with a query'],
    ['/studio/some/deep/link', 'a deep link'],
    ['/studio/sampler/missing.wasm', 'a missing file is the page with status 200, never 404'],
    ['/studio/assets/missing.js', 'a missing script too'],
    ['/studio/..%2f..%2fsecret.txt', 'a path that decodes to outside the folder'],
    ['/studio/%2e%2e/secret.txt', 'dot segments, encoded'],
    ['/studio/sampler', 'a folder is not a file'],
  ])('%s answers index.html with status 200 and the headers (%s)', async (url) => {
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.body).toBe(INDEX);
    expect(res.headers['content-type']).toBe('text/html');
    expectIsolated(res.headers);
  });

  it.each([
    ['/studio/assets/app.js', 'text/javascript', 'export {};'],
    ['/studio/assets/app.js?v=3', 'text/javascript', 'export {};'],
    ['/studio/assets/app%2ejs', 'text/javascript', 'export {};'],
    ['/studio/sampler/engine.wasm', 'application/wasm', '\u0000asm'],
    ['/studio/index.html', 'text/html', INDEX],
  ])('%s is the file itself, with the headers', async (url, type, body) => {
    const res = await get(url);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe(type);
    expect(res.body).toBe(body);
    expectIsolated(res.headers);
  });

  it.each(['/', '/favicon.ico', '/s/_/config.json', '/v1/studio/projects', '/studious', '/studio%'])(
    '%s is not the gateway\'s /studio route: untouched, no isolation headers',
    async (url) => {
      const res = await get(url);
      expect(res.status).toBe(404);
      expect(res.headers['cross-origin-opener-policy']).toBeUndefined();
      expect(res.headers['cross-origin-embedder-policy']).toBeUndefined();
    },
  );

  it('rewrites only GET: another method keeps the server\'s own answer, with the headers', async () => {
    const res = await get('/studio/some/deep/link', 'POST');
    expect(res.status).toBe(404);
    expectIsolated(res.headers);
  });

  it('never serves a file outside the app\'s folder', async () => {
    expect(fs.readFileSync(outside, 'utf8')).toBe('not part of the app');
    for (const url of ['/studio/../secret.txt', '/studio/..%2fsecret.txt', '/studio/%2e%2e%2fsecret.txt']) {
      const res = await get(url);
      expect(res.body).not.toContain('not part of the app');
    }
  });

  it('classifies a path as the gateway does', () => {
    const at = (pathname: string, base = '/studio/') => mirror.resolveStudioRequest(root, base, pathname);
    expect(at('/studio')).toBe('index');
    expect(at('/studio/')).toBe('index');
    expect(at('/studio/assets/app.js')).toBe('file');
    expect(at('/studio/assets/app%2ejs')).toBe('file'); // the gateway decodes the path before it looks
    expect(at('/studio/assets/')).toBe('index');
    expect(at('/studio/assets/nope.js')).toBe('index');
    expect(at('/studious')).toBe('outside');
    expect(at('/other/assets/app.js')).toBe('outside');
    expect(at('/studio/assets/app.js', 'studio')).toBe('file');
    expect(mirror.normalBase('/studio')).toBe('/studio/');
    expect(mirror.normalBase('studio/')).toBe('/studio/');
    expect(mirror.normalBase('/')).toBe('/');
  });

  it('registers itself in front of the preview server\'s middlewares with the built folder and the base', () => {
    const used: Middleware[] = [];
    const plugin = mirror.studioGatewayMirrorPlugin();
    expect(plugin.name).toBe('studio-gateway-mirror');
    plugin.configurePreviewServer({
      config: { root: path.dirname(root), base: '/studio/', build: { outDir: 'dist' } },
      middlewares: { use: (handler: Middleware) => used.push(handler) },
    });
    expect(used).toHaveLength(1);
    const req = { url: '/studio', method: 'GET' } as http.IncomingMessage;
    const headers: Record<string, string> = {};
    const res = { setHeader: (name: string, value: string) => { headers[name] = value; } } as unknown as http.ServerResponse;
    let passed = false;
    used[0](req, res, () => { passed = true; });
    expect(passed).toBe(true);
    expect(req.url).toBe('/studio/index.html');
    expect(headers).toEqual(mirror.STUDIO_ISOLATION_HEADERS);
    // The query survives the rewrite, and a request for a real file is left as it is.
    req.url = '/studio?project=1';
    used[0](req, res, () => undefined);
    expect(req.url).toBe('/studio/index.html?project=1');
    req.url = '/studio/index.html?v=2';
    used[0](req, res, () => undefined);
    expect(req.url).toBe('/studio/index.html?v=2');
  });
});
