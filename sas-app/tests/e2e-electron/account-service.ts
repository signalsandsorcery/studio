import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { ElectronApplication } from '@playwright/test';
import { checkSongRequest, Refused, type TransitionRequest } from '../e2e-web/helpers/gateway-rules';
import { browserToolPattern } from '../../src/renderer/services/browserPanelPatterns';
import { transition } from '../e2e-web/helpers/pretended-services';
import { tone } from './tones';

export interface AskedTransition { request: TransitionRequest; /** The sound that was sent, stereo of 16 bits. */ context: Buffer }
export interface SentSong { id: string; title?: string; visibility?: string; glyphs?: string; bytes: Buffer }

/** Transitions that wait, in the order in which they came: one that the app gives up leaves. */
export interface Turns { waiting: (() => void)[]; /** The most that were there at the same time. */ most: number; /** Lets the first one go. */ answer(): void; /** All of them, and those that come later. */ letGo(): void }

/** The account's service, played by the test and outside the app. It refuses what the real one refuses: `refused` says what, and is to stay empty. */
export interface AccountService {
  transitions: AskedTransition[];
  songs: Map<string, SentSong>;
  /** What was asked of the audio service: it answers with half a minute of one tone, 480 Hz the first time, then 240, and so on. */
  sounds: Array<Record<string, unknown>>;
  /** The Glyphs that a song was given after it was sent; null is the site's own again. */
  newGlyphs: Array<{ id: string; sceneGlyphs: unknown[] | null }>;
  refused: string[];
  /** How often a song was sent, with those that were given up. */
  sendings: number;
  /** How loud the transitions are that it makes, out of 32768. */
  loud: number;
  /** The next transition gets this answer in place of a sound. */
  answerOnce(status: number, json: object): void;
  /** From now on a transition, a song, and what the model writes, waits for its answer. The function that comes back lets it go. */
  hold(): () => void;
  /** From now on each transition waits for its own answer. */
  oneByOne(): Turns;
  /** From now on the app is signed in as somebody else. */
  signInAs(name: string): Promise<void>;
  close(): Promise<void>;
}

const bodyOf = async (message: IncomingMessage): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const part of message) parts.push(part as Buffer);
  return Buffer.concat(parts);
};
const plain = (headers: IncomingHttpHeaders): Record<string, string | undefined> => Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, String(value)]));

/** Reads as a token of the account, for a day. */
const tokenOf = (name: string): string => `x.${Buffer.from(JSON.stringify({ sub: name, exp: Math.floor(Date.now() / 1000) + 86_400 })).toString('base64url')}.y`;
const ownerOf = ({ authorization }: Record<string, string | undefined>): string => (JSON.parse(Buffer.from((authorization ?? '').split('.')[1] ?? '', 'base64url').toString() || '{}') as { sub?: string }).sub ?? 'nobody';
const USAGE = { tier: 'free', tier_display_name: 'Free', daily_used: 200, daily_limit: 100_000, daily_remaining: 99_800, monthly_used: 200, monthly_limit: 1_000_000, monthly_remaining: 999_800 };
const PROGRESSION = ['i', 'iv', 'VI', 'V7', 'i', 'iv', 'VII', 'V7'];
/** What the model answers to a description: a bossa in B flat minor with one chord in each bar it was asked for, and other chords each turn. To a drum fill: four strokes in its last bar for the first sound of the kit. To anything else: eight notes to a bar of four, for any part. */
function modelAnswer(asked: string, turn: number): object {
  const kit = /role MUST be one of: ([^.,\\]+)/.exec(asked)?.[1];
  const bars = /EXACTLY (\d+) (?:bar-cells|chords)/.exec(asked)?.[1];
  const content = kit ? { name: `Roll ${turn + 1}`, lengthBars: 1, parts: [{ role: kit, notes: [12, 13, 14, 15].map((startBeat) => ({ pitch: 60, startBeat, durationBeats: 1, velocity: 100 })) }] }
    : bars
    ? { reasoning: 'as described', genre: 'bossa', key: 'Bb minor', bpm: 97, progression: Array.from({ length: Number(bars) }, (_, bar) => PROGRESSION[(bar + turn) % 8]).join(' | ') }
    : { role: 'lead', notes: Array.from({ length: 16 }, (_, i) => ({ pitch: 48 + (i % 4), velocity: 110, startBeat: i, durationBeats: 0.9 })) };
  return { id: `answer-${turn}`, choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(content) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 },
    usage_info: { ...USAGE, daily_requests: 1, monthly_requests: 1 } };
}

/** The words "a calm line" on three long notes, for as many voices as there can be. */
const reading = (turn: number): object => ({ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ functionCall: { name: 'submit_text2voice', args: {
  phrase: 'a calm line', syllables: ['a', 'calm', 'line'], rhythm: [4, 4, 4],
  voices: Array.from({ length: 6 }, (_, voice) => ({ label: `voice ${voice + 1}`, notes: [0, 2, 4].map((degree) => ({ degree: (degree + turn) % 7, octave: 0, rest: false })) })),
} } }] } }], usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 } });

/** Starts it, signs the app in, and sends there whatever the app asks of the world outside this computer. */
export async function accountService(app: ElectronApplication): Promise<AccountService> {
  let turn = 0;
  let once: { status: number; json: object } | undefined, held: Promise<void> | undefined, turns: (Turns & { wait(socket: Socket): Promise<void> }) | undefined, now = 0;
  const service: Omit<AccountService, 'close' | 'signInAs'> = {
    transitions: [], songs: new Map(), sounds: [], newGlyphs: [], refused: [], sendings: 0, loud: 9000,
    answerOnce: (status, json) => { once = { status, json }; },
    hold: () => {
      let go = (): void => undefined;
      held = new Promise<void>((resolve) => { go = resolve; });
      return () => { held = undefined; go(); };
    },
    oneByOne: () => {
      let wait = true;
      const mine: Turns & { wait(socket: Socket): Promise<void> } = {
        waiting: [], most: 0,
        answer: () => { mine.waiting.shift()?.(); },
        letGo: () => { wait = false; mine.waiting.splice(0).forEach((go) => go()); },
        wait: async (socket) => {
          now += 1;
          mine.most = Math.max(mine.most, now);
          if (wait) await new Promise<void>((resolve) => {
            const leave = (): void => { mine.waiting = mine.waiting.filter((one) => one !== go); resolve(); };
            const go = (): void => { socket.off('close', leave); resolve(); };
            socket.once('close', leave);
            mine.waiting.push(go);
          });
          now -= 1;
        },
      };
      turns = mine;
      return mine;
    },
  };
  const answer = async (message: IncomingMessage): Promise<{ status: number; json: object; stream?: true }> => {
    const { pathname } = new URL(message.url!, 'http://service');
    const body = await bodyOf(message), headers = plain(message.headers);
    if (pathname === '/v1/me') return { status: 200, json: { id: ownerOf(headers), clerk_user_id: ownerOf(headers), email: `${ownerOf(headers)} of the band`, plan: 'free', status: 'active' } };
    // What the browser comes back with is changed for this once.
    if (pathname === '/oauth/token') return { status: 200, json: { id_token: tokenOf('ann') } };
    if (pathname === '/v1/lyria/transitions') {
      await held;
      await turns?.wait(message.socket);
      if (message.socket.destroyed) return { status: 499, json: {} }; // given up by the app
      if (once) { const mine = once; once = undefined; return mine; }
      const { request, context, answer: json } = transition({ headers: () => headers as Record<string, string>, postDataBuffer: () => body }, undefined, service.loud);
      service.transitions.push({ request, context });
      return { status: 200, json };
    }
    if (pathname === '/v1/gemini/chat/completions') await held;
    if (pathname === '/v1/gemini/chat/completions') return { status: 200, json: modelAnswer(String(body), turn++) };
    // Arps, pads, ensembles and readings are asked for as a call of a tool.
    if (pathname.endsWith(':streamGenerateContent')) {
      const asked = JSON.parse(String(body)) as Parameters<typeof browserToolPattern>[0];
      return { status: 200, stream: true, json: asked.tools?.[0]?.functionDeclarations?.[0]?.name === 'submit_text2voice' ? reading(turn++) : browserToolPattern(asked) };
    }
    if (pathname === '/v1/lyria/generate') {
      const asked = JSON.parse(String(body)) as Record<string, unknown>;
      // What the service's own form takes; anything else is a 422 there.
      if (!Number.isInteger(asked.bpm) || Number(asked.bpm) < 60 || Number(asked.bpm) > 200 || typeof asked.key !== 'string'
        || typeof asked.description !== 'string' || !asked.description || asked.description.length > 1000) throw new Refused(422, 'audio', JSON.stringify(asked).slice(0, 300), { detail: 'Input should be a valid integer' });
      service.sounds.push(asked);
      return { status: 200, json: { audio_content: tone(service.sounds.length % 2 ? 480 : 240, 0.1, 30).toString('base64'), mime_type: 'audio/wav', duration_seconds: 30, sample_rate: 48_000, prompt_used: asked.description, audio_usage_info: USAGE } };
    }
    if (!pathname.startsWith('/v1/songs')) return { status: 404, json: {} };
    if (message.method === 'POST') {
      service.sendings += 1;
      await held;
      if (message.socket.destroyed) return { status: 499, json: {} }; // given up by the app
      checkSongRequest(headers, body);
      const id = createHash('sha256').update(body).digest('hex').slice(0, 16);
      if (service.songs.has(id)) return { status: 200, json: { id, pageUrl: `https://music.test/s/${id}` } };
      service.songs.set(id, { id, title: headers['x-song-title'], visibility: headers['x-song-visibility'], glyphs: headers['x-song-glyphs'], bytes: body });
      return { status: 201, json: { id, pageUrl: `https://music.test/s/${id}` } };
    }
    const id = pathname.split('/').pop()!;
    if (!service.songs.has(id)) return { status: 404, json: {} };
    if (message.method === 'DELETE') service.songs.delete(id);
    if (message.method === 'PATCH') {
      const { sceneGlyphs } = JSON.parse(String(body)) as { sceneGlyphs: unknown[] | null };
      service.newGlyphs.push({ id, sceneGlyphs });
      return { status: 200, json: { id, scenes: (sceneGlyphs ?? [null]).map((glyph) => ({ glyph })) } };
    }
    return { status: 200, json: {} };
  };
  const server = createServer((message, response) => {
    void answer(message).catch((error: Error) => {
      service.refused.push(error.message);
      return { stream: undefined, ...(error instanceof Refused ? { status: error.status, json: error.json } : { status: 500, json: {} }) };
    }).then(({ status, json, stream }) => {
      response.writeHead(status, { 'content-type': stream ? 'text/event-stream' : 'application/json' });
      response.end(stream ? `data: ${JSON.stringify(json)}\n\n` : JSON.stringify(json));
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const signInAs = (name: string): Promise<void> => app.evaluate((_, token) => { process.env.CLERK_AUTH_TOKEN = token; }, tokenOf(name));
  await signInAs('ann');
  await app.evaluate((_, port) => {
    const real = globalThis.fetch;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.hostname === '127.0.0.1' ? real(input, init) : real(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
    }) as typeof fetch;
  }, (server.address() as AddressInfo).port);
  return Object.assign(service, { signInAs, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) });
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
