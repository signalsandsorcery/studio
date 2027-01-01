import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication } from '@playwright/test';
import { checkSongRequest, Refused, type TransitionRequest } from '../e2e-web/helpers/gateway-rules';
import { transition } from '../e2e-web/helpers/pretended-services';

export interface AskedTransition { request: TransitionRequest; /** The sound that was sent, stereo of 16 bits. */ context: Buffer }
export interface SentSong { id: string; title?: string; visibility?: string; glyphs?: string; bytes: Buffer }

/** The account's service, played by the test and outside the app. It refuses what the real one refuses: `refused` says what, and is to stay empty. */
export interface AccountService {
  transitions: AskedTransition[];
  songs: Map<string, SentSong>;
  refused: string[];
  /** The next transition gets this answer in place of a sound. */
  answerOnce(status: number, json: object): void;
  /** From now on a transition waits for its answer. The function that comes back lets it go. */
  hold(): () => void;
  close(): Promise<void>;
}

const bodyOf = async (message: IncomingMessage): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const part of message) parts.push(part as Buffer);
  return Buffer.concat(parts);
};
const plain = (headers: IncomingHttpHeaders): Record<string, string | undefined> => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)]));

/** Reads as a token of the account, for a day. */
const signedIn = `x.${Buffer.from(JSON.stringify({ sub: 'ann', exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.y`;
const PROGRESSION = ['i', 'iv', 'VI', 'V7', 'i', 'iv', 'VII', 'V7'];
/** What the model answers: a bossa in B flat minor with one chord in each bar it was asked for, and other chords each turn. */
function modelAnswer(asked: string, turn: number): object {
  const bars = /EXACTLY (\d+) (?:bar-cells|chords)/.exec(asked)?.[1];
  if (!bars) throw new Error(`the model was asked something else: ${asked.slice(0, 300)}`);
  const content = JSON.stringify({ reasoning: 'as described', genre: 'bossa', key: 'Bb minor', bpm: 97, progression: Array.from({ length: Number(bars) }, (_, bar) => PROGRESSION[(bar + turn) % 8]).join(' | ') });
  return { id: `answer-${turn}`, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
    usage_info: { tier: 'free', tier_display_name: 'Free', daily_used: 200, daily_limit: 100_000, daily_remaining: 99_800, monthly_used: 200, monthly_limit: 1_000_000, monthly_remaining: 999_800, daily_requests: 1, monthly_requests: 1 } };
}

/** Starts it, signs the app in, and sends there whatever the app asks of the world outside this computer. */
export async function accountService(app: ElectronApplication): Promise<AccountService> {
  let turn = 0;
  let once: { status: number; json: object } | undefined, held: Promise<void> | undefined;
  const service: Omit<AccountService, 'close'> = {
    transitions: [], songs: new Map(), refused: [],
    answerOnce: (status, json) => { once = { status, json }; },
    hold: () => {
      let go = (): void => undefined;
      held = new Promise<void>((resolve) => { go = resolve; });
      return () => { held = undefined; go(); };
    },
  };
  const answer = async (message: IncomingMessage): Promise<{ status: number; json: object }> => {
    const { pathname } = new URL(message.url!, 'http://service');
    const body = await bodyOf(message), headers = plain(message.headers);
    if (pathname === '/v1/me') return { status: 200, json: { id: 'ann', clerk_user_id: 'ann', email: 'ann of the band', plan: 'free', status: 'active' } };
    // What the browser comes back with is changed for this once.
    if (pathname === '/oauth/token') return { status: 200, json: { id_token: signedIn } };
    if (pathname === '/v1/lyria/transitions') {
      await held;
      if (once) { const mine = once; once = undefined; return mine; }
      const { request, context, answer: json } = transition({ headers: () => headers as Record<string, string>, postDataBuffer: () => body });
      service.transitions.push({ request, context });
      return { status: 200, json };
    }
    if (pathname === '/v1/gemini/chat/completions') return { status: 200, json: modelAnswer(String(body), turn++) };
    if (!pathname.startsWith('/v1/songs')) return { status: 404, json: {} };
    if (message.method === 'POST') {
      checkSongRequest(headers, body);
      const id = `song${String(service.songs.size + 1).padStart(12, '0')}`;
      service.songs.set(id, { id, title: headers['x-song-title'], visibility: headers['x-song-visibility'], glyphs: headers['x-song-glyphs'], bytes: body });
      return { status: 201, json: { id, pageUrl: `https://music.test/s/${id}` } };
    }
    const id = pathname.split('/').pop()!;
    if (!service.songs.has(id)) return { status: 404, json: {} };
    if (message.method === 'DELETE') service.songs.delete(id);
    return { status: 200, json: {} };
  };
  const server = createServer((message, response) => {
    void answer(message).catch((error: Error) => {
      service.refused.push(error.message);
      return error instanceof Refused ? { status: error.status, json: error.json } : { status: 500, json: {} };
    }).then(({ status, json }) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  await app.evaluate((_, port) => {
    const real = globalThis.fetch;
    process.env.CLERK_AUTH_TOKEN = `x.${Buffer.from('{"sub":"ann"}').toString('base64url')}.y`;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.hostname === '127.0.0.1' ? real(input, init) : real(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
    }) as typeof fetch;
  }, (server.address() as AddressInfo).port);
  return { ...service, close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

/** How loud one pitch is in some frames of a sound that was sent, in dB. */
export function pitchLevel(context: Buffer, hertz: number, from: number, to: number): number {
  let real = 0, imaginary = 0;
  for (let i = from; i < to; i += 1) {
    const value = context.readInt16LE(i * 4) / 32768, at = (2 * Math.PI * hertz * i) / 48_000;
    real += value * Math.cos(at);
    imaginary -= value * Math.sin(at);
  }
  return 20 * Math.log10(Math.max(1e-6, (2 * Math.hypot(real, imaginary)) / (to - from)));
}
