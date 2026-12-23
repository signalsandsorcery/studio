/**
 * Tests for the LLM mock backend — Phase 5E.
 *
 * Asserts the env-flag dispatch, fixture lookup precedence, and the
 * stable hash key used for fixture filenames.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  fixtureKey,
  isMockLlmEnabled,
  mockChatCompletion,
} from '../gateway-client-mock';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
} from '../../../shared/types/gateway-client.types';

const REQUEST: ChatCompletionRequest = {
  model: 'gemini-2.5-flash',
  messages: [
    { role: 'system', content: 'You are a music generator.' },
    { role: 'user', content: 'Make a 4-bar bassline in A minor.' },
  ],
  temperature: 0.7,
};

afterEach(() => {
  delete process.env.MOCK_LLM_BACKEND;
  delete process.env.MOCK_LLM_FIXTURE_FILE;
  delete process.env.MOCK_LLM_FIXTURE_DIR;
});

const FIXTURE_USAGE_INFO: ChatCompletionResponse['usage_info'] = {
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
};

describe('isMockLlmEnabled', () => {
  it("returns false when the env flag isn't set", () => {
    expect(isMockLlmEnabled()).toBe(false);
  });

  it.each(['1', 'true'])("returns true when MOCK_LLM_BACKEND='%s'", (v) => {
    process.env.MOCK_LLM_BACKEND = v;
    expect(isMockLlmEnabled()).toBe(true);
  });

  it.each(['0', 'false', ''])("returns false when MOCK_LLM_BACKEND='%s'", (v) => {
    process.env.MOCK_LLM_BACKEND = v;
    expect(isMockLlmEnabled()).toBe(false);
  });
});

describe('fixtureKey', () => {
  it('returns the same hash for identical model + messages', () => {
    const a = fixtureKey(REQUEST);
    const b = fixtureKey({ ...REQUEST });
    expect(a).toBe(b);
    expect(a).toHaveLength(40); // sha1 hex
  });

  it('changes when the model changes', () => {
    const a = fixtureKey(REQUEST);
    const b = fixtureKey({ ...REQUEST, model: 'gemini-3.1-pro-preview' });
    expect(a).not.toBe(b);
  });

  it('changes when the user message changes', () => {
    const a = fixtureKey(REQUEST);
    const b = fixtureKey({
      ...REQUEST,
      messages: [
        { role: 'system', content: 'You are a music generator.' },
        { role: 'user', content: 'Different prompt.' },
      ],
    });
    expect(a).not.toBe(b);
  });

  it('ignores temperature / max_tokens (only model + messages key the hash)', () => {
    const a = fixtureKey(REQUEST);
    const b = fixtureKey({ ...REQUEST, temperature: 0.0, max_tokens: 9999 });
    expect(a).toBe(b);
  });
});

describe('mockChatCompletion', () => {
  it('falls back to the canned default when no fixture is configured', async () => {
    const r = await mockChatCompletion(REQUEST);
    expect(r.id).toBe('mock-completion');
    expect(r.choices).toHaveLength(1);
    const content = r.choices[0].message.content;
    expect(content).toContain('"notes"');
    // Default response should round-trip as JSON.
    const parsed = JSON.parse(content);
    expect(Array.isArray(parsed.notes)).toBe(true);
    expect(parsed.notes.length).toBeGreaterThan(0);
  });

  it('answers each question with its own answer, and fails on one it has none for', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-'));
    const file = path.join(tmp, 'answers.json');
    fs.writeFileSync(file, JSON.stringify({ answers: [{ when: 'which sound', content: 'Keys' }, { when: 'which notes', content: '[]' }] }));
    process.env.MOCK_LLM_FIXTURE_FILE = file;
    const ask = async (content: string) => (await mockChatCompletion({ ...REQUEST, messages: [{ role: 'user', content }] })).choices[0].message.content;
    expect([await ask('Say which notes to play'), await ask('Say which sound fits')]).toEqual(['[]', 'Keys']);
    await expect(ask('Something else')).rejects.toThrow('no answer for: Something else');
    fs.rmSync(tmp, { recursive: true });
  });

  it('reads MOCK_LLM_FIXTURE_FILE for every request when set', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-'));
    const file = path.join(tmp, 'single.json');
    const fixture: ChatCompletionResponse = {
      id: 'fixed-id', object: 'chat.completion', created: 0, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      usage_info: FIXTURE_USAGE_INFO,
    };
    fs.writeFileSync(file, JSON.stringify(fixture));
    process.env.MOCK_LLM_FIXTURE_FILE = file;

    const r1 = await mockChatCompletion(REQUEST);
    expect(r1.id).toBe('fixed-id');
    // Different request, same fixture file → same response.
    const r2 = await mockChatCompletion({ ...REQUEST, model: 'something-else' });
    expect(r2.id).toBe('fixed-id');

    fs.rmSync(tmp, { recursive: true });
  });

  it('reads MOCK_LLM_FIXTURE_DIR keyed by hash, falls back to default on miss', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-dir-'));
    const key = fixtureKey(REQUEST);
    const fixture: ChatCompletionResponse = {
      id: `dir-${key.slice(0, 6)}`, object: 'chat.completion', created: 0, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'matched' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      usage_info: FIXTURE_USAGE_INFO,
    };
    fs.writeFileSync(path.join(tmp, `${key}.json`), JSON.stringify(fixture));
    process.env.MOCK_LLM_FIXTURE_DIR = tmp;

    const r1 = await mockChatCompletion(REQUEST);
    expect(r1.id).toBe(fixture.id);
    // A request with a different hash falls back to default.
    const r2 = await mockChatCompletion({ ...REQUEST, model: 'unknown-model' });
    expect(r2.id).toBe('mock-completion');

    fs.rmSync(tmp, { recursive: true });
  });

  it('FIXTURE_FILE wins over FIXTURE_DIR when both are set', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mock-llm-'));
    const dirFile = path.join(tmpDir, `${fixtureKey(REQUEST)}.json`);
    const dirFixture: ChatCompletionResponse = {
      id: 'from-dir', object: 'chat.completion', created: 0, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'd' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      usage_info: FIXTURE_USAGE_INFO,
    };
    fs.writeFileSync(dirFile, JSON.stringify(dirFixture));

    const singleFile = path.join(tmpDir, 'single.json');
    const singleFixture: ChatCompletionResponse = { ...dirFixture, id: 'from-single' };
    fs.writeFileSync(singleFile, JSON.stringify(singleFixture));

    process.env.MOCK_LLM_FIXTURE_FILE = singleFile;
    process.env.MOCK_LLM_FIXTURE_DIR = tmpDir;
    const r = await mockChatCompletion(REQUEST);
    expect(r.id).toBe('from-single');

    fs.rmSync(tmpDir, { recursive: true });
  });
});
