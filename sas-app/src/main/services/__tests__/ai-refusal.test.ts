/**
 * @jest-environment node
 *
 * Why the account's AI service refused, from its answer to what a panel gets. The service's words are other ones than
 * Studio ever wrote: only its codes count.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockToken: { now: string | null } = { now: 'a-token' };
jest.mock('electron', () => ({ BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] }, app: { isPackaged: false, getPath: () => '/tmp', getVersion: () => '0' } }));
jest.mock('../../auth/clerk-oauth', () => ({ getValidAuthToken: async () => mockToken.now, refreshAccessToken: async () => { throw new Error('no'); } }));
jest.mock('../../auth/token-storage', () => ({ hasToken: () => true }));
// The settings: the real ones would be made in the folder of the user who runs the tests.
jest.mock('electron-store', () => ({ __esModule: true, default: class { get(): undefined { return undefined; } set(): void { /* not kept */ } } }));

import { panelErrorOf } from '../ai-refusal';
import { geminiChatCompletion } from '../gateway-client';
import { LLMService } from '../llm-service';

const realFetch = global.fetch;
const answers = (status: number, detail: unknown): void => { global.fetch = (async () => Response.json({ detail }, { status })) as typeof fetch; };
const caught = async (work: () => Promise<unknown>): Promise<Error> => work().then(() => { throw Error('it was not refused'); }, (error: Error) => error);

describe('a refusal of the AI service', () => {
  beforeEach(() => {
    mockToken.now = 'a-token';
    for (const say of ['log', 'warn', 'error'] as const) jest.spyOn(console, say).mockImplementation(() => undefined);
  });
  afterEach(() => { global.fetch = realFetch; jest.restoreAllMocks(); });

  it.each([
    ['daily_limit_exceeded', 'DAILY_LIMIT'], ['monthly_limit_exceeded', 'MONTHLY_LIMIT'], ['another_limit', 'LIMIT'],
  ])('%s reaches the panel as a used-up quota, with the service\'s own sentence', async (error, code) => {
    answers(429, { error, message: 'Enough for now.' });
    const refused = await caught(() => LLMService.getInstance().generate({ system: 's', user: 'u' }));
    expect(refused).toMatchObject({ code, message: 'Enough for now.' });
    expect(panelErrorOf(refused, 'It failed')).toMatchObject({ code: 'LLM_BUDGET_EXCEEDED', message: 'Enough for now.' });
  });

  it.each([['the sign-in has expired', 'a-token'], ['nobody is signed in', null]])('%s: the panel is told to ask for it', async (_why, token) => {
    mockToken.now = token;
    answers(401, 'No.');
    const refused = await caught(() => LLMService.getInstance().generate({ system: 's', user: 'u' }));
    expect(panelErrorOf(refused, 'It failed')).toMatchObject({ code: 'NOT_AUTHENTICATED', message: 'Please log in to use AI features.' });
  });

  it('another failure is none of these, whatever its words are', async () => {
    answers(400, 'the authentication quota of daily_limit_exceeded, please log in');
    const failed = await caught(() => geminiChatCompletion({ model: 'm', messages: [{ role: 'user', content: 'u' }] }));
    expect(panelErrorOf(failed, 'It failed')).toMatchObject({ code: 'LLM_UNAVAILABLE', message: expect.stringMatching(/^It failed: /) });
  });

  it.each([[429, { error: 'daily_limit_exceeded', message: 'Enough for now.' }, 'DAILY_LIMIT'], [401, 'No.', 'SIGNED_OUT']])('a part is not asked for again after a refusal (%s)', async (status, detail, refused) => {
    let asked = 0;
    global.fetch = (async () => { asked += 1; return Response.json({ detail }, { status }); }) as typeof fetch;
    const { generateClipWithLLM } = await import('../../tools/generation-midi-tools');
    const answer = await generateClipWithLLM({ role: 'bass', key: 'C', mode: 'minor', bars: 4 } as Parameters<typeof generateClipWithLLM>[0]);
    expect(answer).toMatchObject({ success: false, refused });
    expect(asked).toBe(1);
  });
});
