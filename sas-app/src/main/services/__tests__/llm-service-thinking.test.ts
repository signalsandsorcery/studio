/**
 * Role aliases + thinking policy on the chat-completion path (2026-09-16).
 *
 * Plugins send `LLM_MODEL.BEST` / `LIGHTWEIGHT` (SDK 3.17.0); LLMService is
 * the single place that turns a role into the registry's Gemini id, and it
 * sends the registry's thinking policy (`low`) unless the caller or the
 * operator env override says otherwise.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const mockGeminiChatCompletion = jest.fn();
const mockGeminiGenerateWithToolsPI = jest.fn();
jest.mock('../gateway-client', () => ({
  geminiChatCompletion: mockGeminiChatCompletion,
  geminiGenerateWithToolsPI: mockGeminiGenerateWithToolsPI,
}));
jest.mock('../../tracking/llm-request-logger', () => ({
  getLLMRequestLogger: jest.fn().mockReturnValue({ logGeneration: jest.fn() }),
}));

import { LLMService, resolveThinkingLevel } from '../llm-service';
import { GEMINI_MODELS, GEMINI_THINKING } from '../../config/llm-models';

const ENV = GEMINI_THINKING.ENV_OVERRIDE;

describe('resolveThinkingLevel', () => {
  it('defaults to the registry policy', () => {
    expect(resolveThinkingLevel(undefined, {})).toBe('low');
  });
  it('honours the caller in SDK or Google vocabulary', () => {
    expect(resolveThinkingLevel('HIGH', {})).toBe('high');
    expect(resolveThinkingLevel('medium', {})).toBe('medium');
  });
  it('lets the operator env force a level or Google\'s default', () => {
    expect(resolveThinkingLevel('HIGH', { [ENV]: 'minimal' })).toBe('minimal');
    expect(resolveThinkingLevel('HIGH', { [ENV]: 'off' })).toBeUndefined();
    expect(resolveThinkingLevel(undefined, { [ENV]: 'OFF' })).toBeUndefined();
  });
  it('ignores garbage in the env and the request', () => {
    expect(resolveThinkingLevel('turbo' as never, { [ENV]: 'nope' })).toBe('low');
  });
});

describe('LLMService role + thinking wiring', () => {
  let service: LLMService;
  const savedEnv = process.env[ENV];

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env[ENV];
    (LLMService as unknown as { instance: null }).instance = null;
    service = LLMService.getInstance();
    mockGeminiChatCompletion.mockResolvedValue({ choices: [{ message: { content: 'ok' } }] } as never);
    mockGeminiGenerateWithToolsPI.mockResolvedValue({ candidates: [] } as never);
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env[ENV];
    else process.env[ENV] = savedEnv;
  });

  it('generate(): role → registry id, policy thinking level, optional max_tokens', async () => {
    await service.generate({ system: 's', user: 'u' }, 'best', { maxTokens: 4096 });
    expect(mockGeminiChatCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ model: GEMINI_MODELS.BEST, thinking_level: 'low', max_tokens: 4096 }),
    );
  });

  it('generate(): no model → BEST; lightweight → LIGHTWEIGHT; raw id passes through', async () => {
    await service.generate({ system: 's', user: 'u' });
    await service.generate({ system: 's', user: 'u' }, 'lightweight');
    await service.generate({ system: 's', user: 'u' }, 'gemini-2.5-flash');
    const models = mockGeminiChatCompletion.mock.calls.map((c) => (c[0] as { model: string }).model);
    expect(models).toEqual([GEMINI_MODELS.BEST, GEMINI_MODELS.LIGHTWEIGHT, 'gemini-2.5-flash']);
  });

  it('generate(): caller HIGH and env off are both respected', async () => {
    await service.generate({ system: 's', user: 'u' }, undefined, { thinkingLevel: 'HIGH' });
    expect(mockGeminiChatCompletion).toHaveBeenLastCalledWith(expect.objectContaining({ thinking_level: 'high' }));

    process.env[ENV] = 'off';
    await service.generate({ system: 's', user: 'u' }, undefined, { thinkingLevel: 'HIGH' });
    const last = mockGeminiChatCompletion.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(last).not.toHaveProperty('thinking_level');
  });

  it('generateWithTools(): resolves the role before the pi-ai path sees it', async () => {
    await service.generateWithTools({ model: 'best', contents: [] });
    expect(mockGeminiGenerateWithToolsPI).toHaveBeenCalledWith(
      expect.objectContaining({ model: GEMINI_MODELS.BEST }),
      undefined,
    );
  });
});
