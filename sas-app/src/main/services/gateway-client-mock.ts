/**
 * Mock LLM backend for tests — Phase 5E.
 *
 * Replaces network calls to the gateway with fixture lookups when the
 * `MOCK_LLM_BACKEND=1` env-flag is set. Fixtures live at
 * `tests/fixtures/llm/<sha1(model|messages)>.json` and contain the full
 * `ChatCompletionResponse` shape — copy-paste a real response into a
 * fixture and the next run will replay it deterministically.
 *
 * Lookup precedence:
 *   1. `MOCK_LLM_FIXTURE_FILE` env-var (single fixture, every call returns it; or `{ answers: [{ when, content }] }`:
 *      the first whose `when` is in the messages).
 *   2. `MOCK_LLM_FIXTURE_DIR/<hash>.json` keyed on the prompt fingerprint.
 *   3. The default canned MIDI response below — keeps tests green when the
 *      caller doesn't care about response content.
 *
 * **Not for production.** This module is only loaded inside
 * `gateway-client.ts` when the env-flag is set; without the flag it's
 * dead code.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
} from '../../shared/types/gateway-client.types';

const ENV_FLAG = 'MOCK_LLM_BACKEND';
const ENV_FIXTURE_FILE = 'MOCK_LLM_FIXTURE_FILE';
const ENV_FIXTURE_DIR = 'MOCK_LLM_FIXTURE_DIR';

interface Answers { answers: { when: string; content: string }[] }

/** True ⇔ tests asked us to bypass the network. */
export function isMockLlmEnabled(): boolean {
  const v = process.env[ENV_FLAG];
  return v === '1' || v === 'true';
}

/** Hash the request to a stable fixture filename. */
export function fixtureKey(request: ChatCompletionRequest): string {
  const payload = JSON.stringify({
    model: request.model,
    messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
  });
  return crypto.createHash('sha1').update(payload).digest('hex');
}

/**
 * Resolve a fixture for the given request. Returns `null` if no fixture
 * is configured, in which case `mockChatCompletion` falls back to the
 * default canned response.
 */
function loadFixture(request: ChatCompletionRequest): ChatCompletionResponse | null {
  const single = process.env[ENV_FIXTURE_FILE];
  if (single) {
    let fixture: ChatCompletionResponse | Answers | null = null;
    try {
      fixture = JSON.parse(fs.readFileSync(single, 'utf-8')) as ChatCompletionResponse | Answers;
    } catch (err) {
      console.warn(`[mock-llm] Failed to read MOCK_LLM_FIXTURE_FILE=${single}:`, err);
    }
    if (fixture && !('answers' in fixture)) return fixture;
    if (fixture) {
      const asked = request.messages.map((m) => String(m.content)).join('\n');
      const answer = fixture.answers.find(({ when }) => asked.includes(when));
      if (!answer) throw new Error(`[mock-llm] no answer for: ${asked.slice(0, 200)}`);
      return { ...DEFAULT_RESPONSE, choices: [{ index: 0, message: { role: 'assistant', content: answer.content }, finish_reason: 'stop' }] };
    }
  }
  const dir = process.env[ENV_FIXTURE_DIR];
  if (dir) {
    const file = path.join(dir, `${fixtureKey(request)}.json`);
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf-8')) as ChatCompletionResponse;
      } catch (err) {
        console.warn(`[mock-llm] Failed to read fixture ${file}:`, err);
      }
    }
  }
  return null;
}

/**
 * Default canned response — a generic 4-bar 4/4 MIDI loop the v1
 * generation pipeline will accept. Tests that need specific note content
 * should ship a fixture file.
 */
const DEFAULT_RESPONSE: ChatCompletionResponse = {
  id: 'mock-completion',
  object: 'chat.completion',
  created: 0,
  model: 'mock-model',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: JSON.stringify({
          notes: [
            { pitch: 60, start_beat: 0, duration_beats: 1, velocity: 90 },
            { pitch: 62, start_beat: 1, duration_beats: 1, velocity: 90 },
            { pitch: 64, start_beat: 2, duration_beats: 1, velocity: 90 },
            { pitch: 65, start_beat: 3, duration_beats: 1, velocity: 90 },
          ],
          length_beats: 16,
        }),
      },
      finish_reason: 'stop',
    },
  ],
  usage: {
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
  },
  usage_info: {
    tier: 'mock',
    tier_display_name: 'Mock',
    daily_used: 0,
    daily_limit: 0,
    daily_remaining: 0,
    monthly_used: 0,
    monthly_limit: 0,
    monthly_remaining: 0,
    daily_requests: 0,
    monthly_requests: 0,
  },
};

export async function mockChatCompletion(
  request: ChatCompletionRequest,
): Promise<ChatCompletionResponse> {
  const fixture = loadFixture(request);
  return fixture ?? DEFAULT_RESPONSE;
}
