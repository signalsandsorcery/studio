/** The parts of the outside services that a test plays itself. What the real ones refuse is refused here too: gateway-rules.ts. */
import type { Request, Route } from '@playwright/test';
import { expect, type WebLabDiagnostics } from '../../e2e-electron/fixtures/web-fixture';
import { checkSongRequest, planTransition, Refused, type TransitionRequest } from './gateway-rules';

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
 * The service's part: a tone in the silence it was sent, with a bar of each side around it. With `late`, hits so many frames after
 * the bar lines. A request that the real service would not take throws `Refused`.
 */
export function transition(asking: Pick<Request, 'headers' | 'postDataBuffer'>, late?: number): Made {
  const { request, context, clip, lines, chords } = planTransition(asking.headers(), asking.postDataBuffer() ?? Buffer.alloc(0));
  const [from, to] = request.gapFrames;
  const sound = Buffer.from(context.subarray(clip[0] * 4, clip[1] * 4));
  const put = (frame: number, value: number): void => { for (const side of [0, 2]) sound.writeInt16LE(Math.round(value), frame * 4 + side); };
  for (let i = from; i < to; i += 1) put(i - clip[0], 9000 * Math.sin(i / 10));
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
