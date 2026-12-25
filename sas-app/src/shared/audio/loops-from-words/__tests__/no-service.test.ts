/** @jest-environment node */
import { loopRefusal } from '../maker';
import { NOT_CONNECTED, withoutService } from '../no-service';
import { PAID } from '../paid';
import { PAID as BUILT_FOR_IT } from '../paid-on';

const MAKE = 'https://service.example/v1/lyria/generate';
function setup(answer: () => Promise<Response> = async () => Response.json({})) {
  const sent: string[] = [];
  const real = (async (input: string | URL | Request) => { sent.push(input instanceof Request ? input.url : String(input)); return answer(); }) as typeof fetch;
  return { sent, send: withoutService(real, () => 'https://studio.example/studio/try/') };
}

it('a test build is without the service unless it is built with it', () => {
  expect([PAID, BUILT_FOR_IT]).toEqual([false, true]);
});

it('nothing that could cost leaves for the service, however it is asked', async () => {
  const { sent, send } = setup();
  await send(MAKE, { method: 'POST', body: '{}' });
  await send(new URL(MAKE), { method: 'post' });
  await send(new Request(MAKE, { method: 'POST', body: '{}' }));
  await send('/v1/lyria/generate?a=1', { method: 'POST' });
  await send('https://service.example//v1/any/model', { method: 'PUT' });
  expect(sent.map((url) => new URL(url).hostname)).toEqual(Array(5).fill('not-connected.invalid'));
  expect(sent[3]).toMatch(/\/v1\/lyria\/generate\?a=1$/);
});

it('reading, and what is not for the service, goes where it was sent', async () => {
  const { sent, send } = setup();
  const all = ['https://service.example/v1/me/usage', './loop-web/loop_web.wasm'];
  for (const url of all) await send(url);
  await send('http://127.0.0.1:12410/rpc', { method: 'POST' });
  expect(sent).toEqual([...all, 'http://127.0.0.1:12410/rpc']);
});

it('with nobody to answer it says so, and a stopped request is a stopped one', async () => {
  const { send } = setup(async () => { throw TypeError('fetch failed'); });
  expect((await send(MAKE, { method: 'POST' })).status).toBe(NOT_CONNECTED);
  expect(loopRefusal(NOT_CONNECTED, {})).toBe('This test build is not connected to the service that makes the sound. Nothing was asked for.');
  await expect(send(MAKE, { method: 'POST', signal: AbortSignal.abort() })).rejects.toThrow('fetch failed');
});
