/** The parts of the outside services that a test plays itself. What the real ones refuse is refused here too: gateway-rules.ts. */
import { createHash, randomUUID } from 'node:crypto';
import type { Page, Request, Route } from '@playwright/test';
import { expect, type WebLabDiagnostics } from '../../e2e-electron/fixtures/web-fixture';
import { checkSignedIn, checkSongRequest, planTransition, Refused, type TransitionRequest } from './gateway-rules';

/** The test's own site refused these requests on purpose. Takes exactly them back; any other refusal still fails the test. */
export function asked(diagnostics: WebLabDiagnostics, path: string, status: number): void {
  const mine = diagnostics.httpErrors.filter((error) => new URL(error.url).pathname === path && error.status === status);
  expect(mine).toHaveLength(1);
  diagnostics.httpErrors.splice(diagnostics.httpErrors.indexOf(mine[0]), 1);
  // Both browsers log the refused request once as well.
  const logged = diagnostics.consoleErrors.findIndex((text) => text.startsWith('Failed to load resource') && text.includes(String(status)));
  if (logged >= 0) diagnostics.consoleErrors.splice(logged, 1);
}

interface Made { request: TransitionRequest; context: Buffer; answer: object }

/**
 * The service's part: a tone (`loud` out of 32768) in the silence it was sent, with a bar of each side around it. With `late`, hits so many frames after
 * the bar lines. A request that the real service would not take throws `Refused`.
 */
export function transition(asking: Pick<Request, 'headers' | 'postDataBuffer'>, late?: number, loud = 9000): Made {
  const { request, context, clip, lines, chords } = planTransition(asking.headers(), asking.postDataBuffer() ?? Buffer.alloc(0));
  const [from, to] = request.gapFrames;
  const sound = Buffer.from(context.subarray(clip[0] * 4, clip[1] * 4));
  const put = (frame: number, value: number): void => { for (const side of [0, 2]) sound.writeInt16LE(Math.round(value), frame * 4 + side); };
  for (let i = from; i < to; i += 1) put(i - clip[0], loud * Math.sin(i / 10));
  if (late !== undefined) for (const line of lines) for (let i = 0; i < 2400; i += 1) put(line + late + i, 20_000 * Math.sin(i / 3) * Math.exp(-i / 600));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + sound.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22);
  head.writeUInt32LE(48_000, 24); head.writeUInt32LE(192_000, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(sound.length, 40);
  return { request: { ...request, chords }, context, answer: {
    audio_content: Buffer.concat([head, sound]).toString('base64'), mime_type: 'audio/wav', sample_rate: 48_000, channels: 2, model: 'stand-in', prompt_used: 'Inpaint the silent bars.',
    type: request.type, gap_frames: request.gapFrames, clip_frames: clip, result_frames: context.length / 4, result_sha256: 'a'.repeat(64),
    audio_usage_info: { daily_transitions_used: 1, daily_transition_limit: 30 },
  } };
}

/** The page gets the real service's refusal, and the test fails with the reason. */
async function orRefusal<T>(route: Route, check: () => T): Promise<T> {
  try {
    return check();
  } catch (error) {
    if (error instanceof Refused) await route.fulfill({ status: error.status, json: error.json });
    else await route.abort();
    throw error;
  }
}

/** Answers a page that asks for a transition. */
export async function makeTransition(route: Route, late?: number): Promise<Made> {
  const made = await orRefusal(route, () => transition(route.request(), late));
  await route.fulfill({ json: made.answer });
  return made;
}

/** The song that a page publishes, once the real service would take it with all of its Glyphs. The answer is the test's. */
export const songSent = (route: Route): Promise<{ headers: Record<string, string>; bytes: Buffer }> => orRefusal(route, () => {
  const sent = { headers: route.request().headers(), bytes: route.request().postDataBuffer() ?? Buffer.alloc(0) };
  checkSongRequest(sent.headers, sent.bytes);
  return sent;
});

interface CloudProject {
  meta: { id: string; title: string; current_generation: number; updated_at: string };
  project: Record<string, unknown>; scenes: Record<string, unknown>; mixer_graph: Record<string, unknown>;
  /** What has arrived of its sounds, by fingerprint. */
  sounds: Map<string, Buffer>;
}

/**
 * The songs of one account. A save has to name the generation it was made from, and a sound has to be what its fingerprint says.
 * What the real service refuses is refused, and kept in `refused`: Studio goes on with a copy in the browser then, which hides it.
 */
export async function cloudProjects(page: Page): Promise<{ all: Map<string, CloudProject>; refused: string[] }> {
  const all = new Map<string, CloudProject>();
  const refused: string[] = [];
  const no = (status: number, message: string): never => { throw new Refused(status, 'studio', message, { detail: message }); };
  const title = (value: unknown): string => (typeof value === 'string' && value.trim() && [...value].length <= 200 ? value.trim() : no(422, `the title ${JSON.stringify(value)}`));
  const detail = ({ sounds: _, ...rest }: CloudProject): object => rest;
  const answer = (request: Request): object => {
    checkSignedIn(request.headers());
    const [, id, what, sha] = /\/v1\/studio\/projects(?:\/([^/]+))?(?:\/(commit|blobs))?(?:\/([^/]+))?/.exec(new URL(request.url()).pathname) ?? [];
    const method = request.method();
    const body = method === 'POST' || method === 'PATCH' ? request.postDataJSON() as Record<string, unknown> : {};
    if (!id && method === 'GET') return { projects: [...all.values()].map(({ meta }) => meta) };
    if (!id && method === 'POST') {
      const meta = { id: randomUUID(), title: title(body.title), current_generation: 1, updated_at: new Date().toISOString() };
      const made = { meta, project: { title: meta.title, bpm: 120, key: 'C minor', bars: 8 }, scenes: { active_scene_id: null, scenes: [] }, mixer_graph: { tracks: [] }, sounds: new Map<string, Buffer>() };
      all.set(meta.id, made);
      return detail(made);
    }
    const project = all.get(decodeURIComponent(id ?? '')) ?? no(404, 'Studio project not found.');
    if (what === 'commit') {
      const { expected_generation: from, summary = '' } = body;
      if (!Number.isInteger(from) || Number(from) < 1 || typeof summary !== 'string' || summary.length > 500) no(422, `generation ${from}, summary ${summary}`);
      for (const part of ['project', 'scenes', 'mixer_graph'] as const) {
        const value = body[part];
        if (typeof value !== 'object' || value === null || Array.isArray(value)) no(422, `${part} is no object`);
      }
      if (from !== project.meta.current_generation) no(409, `Generation conflict: expected ${from}.`);
      Object.assign(project, { project: body.project, scenes: body.scenes, mixer_graph: body.mixer_graph });
      project.meta.current_generation += 1;
      project.meta.title = String(project.project.title ?? '').trim().slice(0, 200) || project.meta.title;
      return { generation: project.meta.current_generation, detail: detail(project) };
    }
    if (what === 'blobs' && sha === 'presign-put') {
      const { sha256, ext, kind = 'misc', byte_size: size } = body;
      if (!/^[0-9a-f]{64}$/.test(String(sha256)) || !['wav', 'qoa', 'json'].includes(String(ext)) || !['stem', 'export', 'take', 'misc'].includes(String(kind)) || !Number.isInteger(size) || Number(size) < 1) no(422, `the sound ${JSON.stringify(body)}`);
      const there = project.sounds.get(String(sha256));
      if (there && there.length !== size) no(422, 'This sound is stored already, with another size.');
      return { sha256, key: `${id}/${sha256}.${ext}`, upload_url: there ? '' : `https://sounds.test/${id}/${sha256}`, deduplicated: Boolean(there) };
    }
    if (what === 'blobs') return {};
    if (method === 'PATCH') project.meta.title = title(body.title);
    if (method === 'DELETE') all.delete(project.meta.id);
    return detail(project);
  };
  await page.route(/\/v1\/studio\/projects/, async (route) => {
    try {
      await route.fulfill({ json: answer(route.request()) });
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      refused.push(`${route.request().method()} ${new URL(route.request().url()).pathname}: ${error.message}`);
      await route.fulfill({ status: error.status, json: error.json });
    }
  });
  await page.route('https://sounds.test/**', async (route) => {
    const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'PUT' };
    if (route.request().method() !== 'PUT') return route.fulfill({ status: 204, headers });
    const [, id, sha] = new URL(route.request().url()).pathname.split('/');
    const bytes = route.request().postDataBuffer() ?? Buffer.alloc(0);
    if (createHash('sha256').update(bytes).digest('hex') !== sha) refused.push(`the sound ${sha} is another one`);
    all.get(id!)?.sounds.set(sha!, bytes);
    return route.fulfill({ status: 200, headers });
  });
  return { all, refused };
}

const PROGRESSION = ['Bbm7', 'Ebm7', 'Gbmaj7', 'F7', 'Bbm7', 'Ebm7', 'Abm7', 'Db7'];
/** What the model answers: a scene in B flat minor, as long and in the meter it was asked for, with other chords each turn; and the same notes for any part. */
export function modelAnswer(body: { messages: { role: string; content: string }[] }, turn: number): object {
  const words = body.messages.filter(({ role }) => role === 'user').map(({ content }) => content).join(' ');
  const bars = Number(/(\d+)[ -]bars?\b/i.exec(words)?.[1] ?? 8);
  const timeSignature = /\b(\d{1,2}\/(?:4|8))\b/.exec(words)?.[1] ?? '4/4';
  const content = JSON.stringify({ genre: 'bossa', bpm: 97, bars, timeSignature, key: { tonic: 'Bb', mode: 'minor' }, chords: Array.from({ length: bars }, (_, bar) => PROGRESSION[(bar + turn) % 8]),
    role: 'kick', notes: Array.from({ length: 32 }, (_, startBeat) => ({ pitch: 48, velocity: 115, startBeat, durationBeats: 0.9 })) });
  return { id: `answer-${turn}`, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } };
}
