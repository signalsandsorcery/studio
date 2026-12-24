/** The parts of the outside services that a test plays itself. */
import { expect, type WebLabDiagnostics } from '../../e2e-electron/fixtures/web-fixture';

/** The test's own site refused these requests on purpose. Takes exactly them back; any other refusal still fails the test. */
export function asked(diagnostics: WebLabDiagnostics, path: string, status: number): void {
  const mine = diagnostics.httpErrors.filter((error) => new URL(error.url).pathname === path && error.status === status);
  expect(mine).toHaveLength(1);
  diagnostics.httpErrors.splice(diagnostics.httpErrors.indexOf(mine[0]), 1);
  // Both browsers log the refused request once as well.
  const logged = diagnostics.consoleErrors.findIndex((text) => text.startsWith('Failed to load resource') && text.includes(String(status)));
  if (logged >= 0) diagnostics.consoleErrors.splice(logged, 1);
}

/** The service's part: a tone in the silence it was sent, with a bar of each side around it. With `late`, hits so many frames after the bar lines. */
export function transition(body: Buffer, late?: number): { request: Record<string, unknown>; context: Buffer; answer: object } {
  const wavAt = body.indexOf('RIFF');
  const size = body.readUInt32LE(wavAt + 40);
  const context = body.subarray(wavAt + 44, wavAt + 44 + size);
  const text = body.subarray(wavAt + 44 + size).toString();
  const request = JSON.parse(text.slice(text.indexOf('\r\n\r\n') + 4, text.lastIndexOf('\r\n--'))) as Record<string, unknown> & { gapFrames: [number, number]; bars: { gap: number } };
  const bar = (request.gapFrames[1] - request.gapFrames[0]) / request.bars.gap;
  const clip = [request.gapFrames[0] - bar, request.gapFrames[1] + bar];
  const wav = Buffer.concat([body.subarray(wavAt, wavAt + 44), context.subarray(clip[0] * 4, clip[1] * 4)]);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = request.gapFrames[0]; i < request.gapFrames[1]; i += 1) for (const side of [0, 2]) wav.writeInt16LE(Math.round(9000 * Math.sin(i / 10)), 44 + (i - clip[0]) * 4 + side);
  if (late !== undefined) {
    for (let line = 1; line < clip[1] / bar - clip[0] / bar; line += 1) for (let i = 0; i < 2400; i += 1) {
      for (const side of [0, 2]) wav.writeInt16LE(Math.round(20_000 * Math.sin(i / 3) * Math.exp(-i / 600)), 44 + (line * bar + late + i) * 4 + side);
    }
  }
  return { request, context, answer: {
    audio_content: wav.toString('base64'), mime_type: 'audio/wav', clip_frames: clip, model: 'stand-in', prompt_used: 'Inpaint the silent bars.',
    result_sha256: 'a'.repeat(64), audio_usage_info: { daily_transitions_used: 1, daily_transition_limit: 30 },
  } };
}
