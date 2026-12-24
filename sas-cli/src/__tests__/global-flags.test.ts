/** @jest-environment node */
/** The program's own flags count for every command, wherever they stand: a server that records what it is asked. */
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-flags-'));
jest.mock('os', () => ({ ...jest.requireActual<typeof import('os')>('os'), homedir: () => home }));

type Asked = { method?: string; url?: string; auth?: string; body: string };
let asked: Asked[] = [];
let server: http.Server;
let port = 0;

beforeAll(async () => {
  fs.mkdirSync(path.join(home, '.sas'), { recursive: true });
  fs.writeFileSync(path.join(home, '.sas', 'actions-manifest.json'), JSON.stringify({
    actions: [{ name: 'dsl_track_create', description: '', inputSchema: { type: 'object', properties: { name: { type: 'string' } } } }], fetchedAt: new Date().toISOString(),
  }));
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => { body += String(part); });
    req.on('end', () => {
      asked.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ success: true, data: { success: true, status: 'completed', main: '', renderer: '', userDataPath: '' } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise((done) => server.close(done)); fs.rmSync(home, { recursive: true }); });
afterEach(() => jest.restoreAllMocks());

/** Runs the program with these words; what it asked for, and what it said on stderr. */
async function sas(...words: string[]): Promise<{ asked: Asked[]; said: string }> {
  asked = [];
  let said = '';
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  jest.spyOn(console, 'error').mockImplementation((text) => { said += `${String(text)}\n`; });
  const ended = new Promise<void>((done) => {
    jest.spyOn(process, 'exit').mockImplementation((() => { done(); }) as never);
    setTimeout(done, 1500);
  });
  const argv = process.argv;
  process.argv = ['node', 'sas', ...words];
  try { jest.isolateModules(() => { require('../index'); }); await ended; } finally { process.argv = argv; }
  return { asked, said };
}

const HERE = (): string[] => ['--host', '127.0.0.1', '--port', String(port), '--token', 'mine'];

it.each([['job', 'status', 'j1'], ['job', 'list'], ['job', 'cancel', 'j1'], ['status'], ['logs', 'path']])('%s %s goes to the server it was given, with the token', async (...words) => {
  const { asked: got } = await sas(...HERE(), ...words.filter((word) => word !== undefined));
  expect(got.map(({ auth }) => auth)).toEqual(['Bearer mine']);
});

it('a tool by its name runs behind the flags of the program too', async () => {
  const { asked: got } = await sas(...HERE(), '--json', 'dsl_track_create', '--name', 'Bass');
  expect(got.map(({ url, body }) => [url, JSON.parse(body) as unknown])).toEqual([['/api/v1/execute', { action: 'dsl_track_create', params: { name: 'Bass' } }]]);
});

it('--verbose says each request, without the token; without it nothing is said', async () => {
  const { said } = await sas(...HERE(), '--verbose', 'job', 'status', 'j1');
  expect(said).toMatch(new RegExp(`GET http://127\\.0\\.0\\.1:${port}/api/v1/jobs/j1 -> 200 in \\d+ ms`));
  expect(said).not.toContain('mine');
  expect((await sas(...HERE(), 'job', 'status', 'j1')).said).toBe('');
});
