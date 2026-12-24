/**
 * @jest-environment node
 *
 * The program as a shell runs it: parameters from a file and from a pipe, a plan handed from one command to the next, and
 * how each ends; a job that is waited for, and the events by name. The app at the other end is this test's own.
 */
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const PLAN = { id: 'plan-1', intent: 'a beat', steps: [{ id: 's1' }] };
const plan = { type: 'object', properties: { plan: { type: 'object' }, dryRun: { type: 'boolean' } }, required: ['plan'] };
const ACTIONS = [
  { name: 'sas_create_plan', description: '', cli: { command: 'plan create' }, inputSchema: { type: 'object', properties: { intent: { type: 'string' } } } },
  { name: 'sas_validate_plan', description: '', cli: { command: 'validate' }, inputSchema: plan },
  { name: 'sas_apply_plan', description: '', cli: { command: 'apply' }, inputSchema: plan },
  { name: 'scene_create', description: '', inputSchema: { type: 'object', properties: { name: { type: 'string' }, apply: { type: 'boolean' } }, required: ['name'] } },
];

let folder = '';
let server: Server;
let asked: { action: string; params: Record<string, unknown> }[] = [];
let answers: Record<string, unknown> = {};
const EVENTS = [['domainEvent', { type: 'track:created', seq: 1 }], ['domainEvent', { type: 'scene:created', seq: 2 }], ['jobFailed', { id: 'j' }]] as const;
let waited: number[] = [];

beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), 'sas-given-'));
  const app = resolve(__dirname, '../..');
  const built = spawnSync(process.execPath, [join(app, 'node_modules/typescript/bin/tsc'), '-p', join(app, 'tsconfig.cli.json'), '--outDir', join(folder, 'cli')], { encoding: 'utf8' });
  expect(built.stdout).toBe('');
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => { body += String(part); }).on('end', () => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url!.endsWith('/events/stream')) {
        response.setHeader('Content-Type', 'text/event-stream');
        response.end(EVENTS.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
        return;
      }
      if (request.url!.includes('/jobs/')) {
        const { searchParams, pathname } = new URL(request.url!, 'http://app');
        const status = pathname.split('/')[4];
        const job = { success: true, data: { id: status, status } };
        if (status !== 'running' || !pathname.endsWith('/wait')) { response.end(JSON.stringify(job)); return; }
        const ms = Number(searchParams.get('timeout'));
        waited.push(ms);
        setTimeout(() => { response.statusCode = 408; response.end(JSON.stringify({ success: false, error: `Job running timed out after ${ms}ms` })); }, ms);
        return;
      }
      if (request.method !== 'POST') { response.end(JSON.stringify({ success: true, data: ACTIONS })); return; }
      const call = JSON.parse(body) as (typeof asked)[number];
      asked.push(call);
      response.end(JSON.stringify({ success: true, data: answers[call.action] ?? { success: true } }));
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
}, 60_000);
afterAll(async () => {
  rmSync(folder, { recursive: true, force: true });
  await new Promise((done) => { server.close(done); });
});
beforeEach(() => { asked = []; waited = []; answers = { sas_create_plan: { success: true, changes: { plan: PLAN, routing: 'beat' } } }; });

/** Runs `sas …`, or several with a pipe between them, and answers the last one's end. */
async function sas(...commands: string[][]): Promise<{ code: number | null; out: string; err: string }> {
  const env = { ...process.env, HOME: folder, SAS_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const run = commands.map((args) => spawn(process.execPath, [join(folder, 'cli/sas.js'), ...args], { env, cwd: folder }));
  run.forEach((child, i) => { if (run[i + 1]) child.stdout.pipe(run[i + 1].stdin); else run[0].stdin.end(); });
  const last = run[run.length - 1];
  let out = '';
  let err = '';
  last.stdout.on('data', (part) => { out += String(part); });
  last.stderr.on('data', (part) => { err += String(part); });
  const code = await new Promise<number | null>((done) => { last.on('close', done); });
  return { code, out, err };
}
const file = (name: string, content: string | Buffer): string => { writeFileSync(join(folder, name), content); return `@${name}`; };

it('takes the parameters from a file, also one that PowerShell wrote', async () => {
  expect((await sas(['scene_create', '--json', file('a.json', '{"name":"Verse"}')])).code).toBe(0);
  const wide = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"name":"Refrain é"}', 'utf16le')]);
  expect((await sas(['scene_create', '--json', file('b.json', wide)])).code).toBe(0);
  expect(asked).toEqual([{ action: 'scene_create', params: { name: 'Verse' } }, { action: 'scene_create', params: { name: 'Refrain é' } }]);
});

it('a plan goes from the command that makes it to the one that applies it, with nothing in between', async () => {
  expect((await sas(['plan', 'create', '--intent', 'a beat'], ['apply', '--json', '-', '--dry-run'])).code).toBe(0);
  expect(asked[1]).toEqual({ action: 'sas_apply_plan', params: { plan: PLAN, dryRun: true } });
  // The plan alone, and the parameters as the tool names them.
  await sas(['apply', '--json', file('plan.json', JSON.stringify(PLAN))]);
  await sas(['apply', '--json', file('params.json', JSON.stringify({ plan: PLAN }))]);
  expect(asked.slice(2).map(({ params }) => params)).toEqual([{ plan: PLAN }, { plan: PLAN }]);
});

it('a plan that could not be made is not applied', async () => {
  answers.sas_create_plan = { success: false, error: 'no_intent', message: 'Say what you want.' };
  const { code, err } = await sas(['plan', 'create'], ['apply', '--json', '-']);
  expect(code).toBe(2);
  expect(err).toContain('What was piped in is no plan but a refusal: Say what you want.');
  expect(asked.map(({ action }) => action)).toEqual(['sas_create_plan']);
});

it.each([
  ['a file that is not there', ['--json', '@none.json'], /none\.json cannot be read/],
  ['a file that is not JSON', ['--json', '@bad.json'], /bad\.json is not JSON/],
  ['a list', ['--json', '@list.json'], /list\.json is not a JSON object/],
  ['no name of a file', ['--json', '@'], /--json @ takes a file/],
  ['nothing piped in', ['--json', '-'], /What was piped in is empty/],
])('says so and asks the app nothing: %s', async (_, args, words) => {
  file('bad.json', '{"name":');
  file('list.json', '[1]');
  const { code, err } = await sas(['scene_create', ...args]);
  expect(code).toBe(2);
  expect(err).toMatch(words);
  expect(asked).toEqual([]);
});

it('an invalid plan ends with 1 and still prints what is wrong; a valid one ends with 0', async () => {
  answers.sas_validate_plan = { success: true, changes: { validation: { valid: false, errors: [{ code: 'x' }] } } };
  const bad = await sas(['validate', '--json', file('plan.json', JSON.stringify(PLAN))]);
  expect(bad.code).toBe(1);
  expect(JSON.parse(bad.out)).toEqual(answers.sas_validate_plan);
  answers.sas_validate_plan = { success: true, changes: { validation: { valid: true, errors: [] } } };
  expect((await sas(['sas_validate_plan', '--json', '@plan.json'])).code).toBe(0);
});

it('--apply false is false, and a word without a flag is refused', async () => {
  expect((await sas(['scene_create', '--name', 'A', '--apply', 'false'])).code).toBe(0);
  expect((await sas(['scene_create', '--name', 'A', '--no-apply'])).code).toBe(0);
  expect(asked.map(({ params }) => params)).toEqual([{ name: 'A', apply: false }, { name: 'A', apply: false }]);
  const { code, err } = await sas(['scene_create', '--name', 'A', 'false']);
  expect(code).toBe(2);
  expect(err).toContain('takes nothing for: false');
  expect(asked).toHaveLength(2);
});

it('jobs wait ends differently for a job that failed and for one that still runs', async () => {
  expect((await sas(['jobs', 'wait', 'completed'])).code).toBe(0);
  expect((await sas(['jobs', 'wait', 'failed'])).code).toBe(1);
  const { code, out, err } = await sas(['jobs', 'wait', 'running', '--timeout', '300']);
  expect(code).toBe(4);
  expect(JSON.parse(out)).toEqual({ id: 'running', status: 'running' });
  expect(err).toContain('still running after 300 ms');
  expect(waited[0]).toBeGreaterThan(200);
});

it('events stream gives only those that the filter names', async () => {
  const seen = async (...filter: string[]): Promise<unknown[]> => {
    const { out } = await sas(['events', 'stream', ...filter]);
    return out.trim().split('\n').map((line) => { const { event, data } = JSON.parse(line) as { event: string; data: { type?: string } }; return data.type ?? event; });
  };
  expect(await seen()).toEqual(['track:created', 'scene:created', 'jobFailed']);
  expect(await seen('--filter', 'track:')).toEqual(['track:created']);
  expect(await seen('--filter', 'jobFailed')).toEqual(['jobFailed']);
});

it('help and list-actions say what the numbers at the end mean, and the list itself stays as it is', async () => {
  for (const args of [['help'], ['help', 'scene_create'], ['--pretty', 'list-actions']]) expect((await sas(args)).out).toMatch(/exit codes/i);
  const list = await sas(['list-actions']);
  expect(list.err).toContain('exit codes: 0 done, 1 refused or failed');
  expect(JSON.parse(list.out)).toEqual(ACTIONS.map(({ name, description }) => ({ name, description })));
});
