/** What a musician hears when the account's service says no, and when it says nothing. */
import { BrowserAccountRequests } from '../browserAccountRequests';
import { loadBrowserShim } from './loadBrowserShim';

type Answer = { success: boolean; error?: string; errorCategory?: string };
type Api = {
  gateway: {
    getUser(): Promise<Answer>;
    getUsage(): Promise<Answer>;
    geminiChatCompletion(request: object): Promise<Answer>;
    onAuthExpired(cb: () => void): () => void;
    onTokenLimitExceeded(cb: (usage: object) => void): () => void;
  };
};
const reply = (status: number, body: unknown = {}): Response => ({ ok: status < 300, status, json: async () => body }) as Response;

describe('a refused request to the account\'s service', () => {
  let api: Api;
  let sent: string[];
  let answers: (() => Response)[];
  let token: string;
  const expired = jest.fn();
  const limited = jest.fn();
  const ask = (): Promise<Answer> => api.gateway.geminiChatCompletion({ messages: [] });

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    sent = [];
    token = 'old';
    expired.mockClear();
    limited.mockClear();
    global.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
      if (!String(url).includes('/v1/')) return reply(404); // the sign-in service's own settings
      sent.push((init?.headers as Record<string, string>).Authorization);
      return (answers.length > 1 ? answers.shift()! : answers[0])();
    }) as unknown as typeof fetch;
    api = loadBrowserShim<Api>();
    Object.assign(window, { __SAS_CLERK_GET_TOKEN__: async (renew?: boolean) => (renew ? (token = 'new') : token) });
    api.gateway.onAuthExpired(expired);
    api.gateway.onTokenLimitExceeded(limited);
  });
  afterEach(() => { jest.restoreAllMocks(); Reflect.deleteProperty(window, '__SAS_CLERK_GET_TOKEN__'); });

  it('is sent once more with a new sign-in, and nobody is told', async () => {
    answers = [() => reply(401), () => reply(200, { fine: true })];
    expect(await ask()).toMatchObject({ success: true });
    expect(sent).toEqual(['Bearer old', 'Bearer new']);
    expect(expired).not.toHaveBeenCalled();
  });

  it('tells once that the sign-in ran out, when a new one is refused too', async () => {
    answers = [() => reply(401)];
    const all = await Promise.all([ask(), ask()]);
    expect(all.map(({ errorCategory }) => errorCategory)).toEqual(['auth', 'auth']);
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('gives the used tokens as Settings reads them, not wrapped as the service sends them', async () => {
    const tokens = { daily_used: 1200, daily_limit: 50000, daily_remaining: 48800, monthly_used: 9000 };
    answers = [() => reply(200, { tier: 'free', tier_display_name: 'Free', tokens, audio: { daily_used: 1 } })];
    expect(await api.gateway.getUsage()).toEqual({ success: true, data: { tier: 'free', tier_display_name: 'Free', ...tokens } });
  });

  it('gives the numbers of a used-up allowance, and none when the service gave none', async () => {
    answers = [() => reply(429, { detail: { message: 'Used up for today.', tier: 'free', daily_used: 900, daily_limit: 800 } })];
    expect(await ask()).toMatchObject({ success: false, errorCategory: 'quota', error: 'Used up for today.' });
    expect(limited).toHaveBeenCalledWith(expect.objectContaining({ tier: 'free', daily_used: 900, daily_limit: 800, monthly_used: 0 }));
    answers = [() => reply(429, { error: 'rate_limit' })];
    expect(await ask()).toMatchObject({ errorCategory: 'quota' });
    expect(limited).toHaveBeenCalledTimes(1);
  });

  it('is a lost sign-in only when the service said so: a service that is down locks nobody out', async () => {
    answers = [() => reply(500)];
    expect(await api.gateway.getUser()).toMatchObject({ errorCategory: 'unreachable' });
    answers = [() => { throw new TypeError('Failed to fetch'); }];
    expect(await api.gateway.getUser()).toMatchObject({ errorCategory: 'unreachable' });
    answers = [() => reply(401)];
    expect(await api.gateway.getUser()).toMatchObject({ errorCategory: 'auth' });
    expect(expired).not.toHaveBeenCalled();
  });
});

describe('a sign-in that ran out before the page listens', () => {
  it('is told to the listener that comes later, once', () => {
    const account = new BrowserAccountRequests(async () => ({}));
    account.tellExpired(1000);
    const heard = jest.fn();
    account.onAuthExpired(heard, 2000);
    expect(heard).toHaveBeenCalledTimes(1);
    account.tellExpired(3000);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('is old news after ten seconds, or once a request with a sign-in went through', async () => {
    const account = new BrowserAccountRequests(async () => ({}));
    const heard = jest.fn();
    account.tellExpired(1000);
    account.onAuthExpired(heard, 11_000);
    account.tellExpired(20_000);
    expect(heard).toHaveBeenCalledTimes(1);
    await account.send({ Authorization: 'new' }, async () => ({ status: 200 }) as Response);
    const late = jest.fn();
    account.onAuthExpired(late, 20_500);
    expect(late).not.toHaveBeenCalled();
  });
});
