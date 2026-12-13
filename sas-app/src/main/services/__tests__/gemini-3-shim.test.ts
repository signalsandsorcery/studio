/**
 * Tests for the Gemini 3.x compat shim — specifically the function-name
 * wire mapping.
 *
 * Gemini rejects the whole request with HTTP 400 INVALID_ARGUMENT when any
 * declared function name fails validation. Its documented grammar is
 * `^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$`, but the validator also enforces
 * undocumented rules — observed live: "Function name contains more than
 * one colon". The shim therefore normalizes to plain identifiers
 * (`[A-Za-z0-9_-]`), the subset every provider accepts. Plugin-skill tools
 * are registered as `plugin:<pluginId>:<skillId>` where pluginId is a
 * scoped npm-style id (`@signalsandsorcery/drum-generator`), so `:`, `@`
 * and `/` used to reach Google verbatim and 400 every chat request that
 * carried the default scene surface (regression: "add some drums"
 * exploding at the first agent turn).
 */

import {
  sanitizeGeminiFunctionName,
  buildFunctionNameMapping,
  piContextFromToolUseRequest,
  piOptionsFromToolUseRequest,
  toolUseResponseFromPI,
} from '../gemini-3-shim';
import type { LLMToolUseRequest } from '../../../shared/types/plugin-sdk.types';
import type { AssistantMessage, Tool, ToolCall } from '../pi-ai-loader';

/**
 * The conservative wire grammar (the contract under test). Deliberately
 * stricter than Google's documented charset: their validator additionally
 * rejects names with more than one colon, so wire names carry no colons or
 * dots at all.
 */
const GEMINI_NAME_GRAMMAR = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

const DRUM_SKILL = 'plugin:@signalsandsorcery/drum-generator:generate_drums';
const INSTRUMENT_SKILL =
  'plugin:@signalsandsorcery/instrument-generator:generate_instrument';

function makeRequest(overrides: Partial<LLMToolUseRequest> = {}): LLMToolUseRequest {
  return {
    model: 'gemini-3.1-pro-preview',
    contents: [{ role: 'user', parts: [{ text: 'add some drums' }] }],
    tools: [
      {
        functionDeclarations: [
          {
            name: DRUM_SKILL,
            description: 'Generate drums',
            parameters: { type: 'object', properties: {} },
          },
          {
            name: INSTRUMENT_SKILL,
            description: 'Generate an instrument',
            parameters: { type: 'object', properties: {} },
          },
          {
            name: 'dsl_generate_midi',
            description: 'Synth MIDI',
            parameters: { type: 'object', properties: {} },
          },
        ],
      },
    ],
    ...overrides,
  };
}

function makeAssistantMessage(
  content: Array<{ text?: string; toolCall?: { name: string; args?: Record<string, unknown>; thoughtSignature?: string } }>
): AssistantMessage {
  return {
    role: 'assistant',
    api: 'google-generative-ai',
    provider: 'google',
    model: 'gemini-3.1-pro-preview',
    content: content.map((c) =>
      c.toolCall
        ? {
            type: 'toolCall' as const,
            id: 'tc-1',
            name: c.toolCall.name,
            arguments: c.toolCall.args ?? {},
            ...(c.toolCall.thoughtSignature !== undefined && {
              thoughtSignature: c.toolCall.thoughtSignature,
            }),
          }
        : { type: 'text' as const, text: c.text ?? '' }
    ),
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 0,
  } as unknown as AssistantMessage;
}

describe('sanitizeGeminiFunctionName', () => {
  it('leaves already-valid names untouched', () => {
    for (const name of [
      'dsl_generate_midi',
      'chat_task_ledger',
      'tool_search',
      'drum-generator',
      '_private',
    ]) {
      expect(sanitizeGeminiFunctionName(name)).toBe(name);
    }
  });

  it('rewrites :, @ and / from namespaced skill names', () => {
    expect(sanitizeGeminiFunctionName(DRUM_SKILL)).toBe(
      'plugin__signalsandsorcery_drum-generator_generate_drums'
    );
  });

  it('emits no colons even though one colon may pass validation today', () => {
    // Google rejected "plugin:_x:y" with the undocumented "more than one
    // colon" rule; we stay clear of the whole class.
    expect(sanitizeGeminiFunctionName('plugin:foo.bar-baz:skill')).toBe(
      'plugin_foo_bar-baz_skill'
    );
  });

  it('produces names that satisfy the Gemini grammar for hostile inputs', () => {
    for (const name of [
      DRUM_SKILL,
      INSTRUMENT_SKILL,
      '2step_sequencer',
      'has spaces and (parens)',
      '@scope/pkg',
      '日本語ツール',
      '-leading-dash',
      '.leading.dot',
      'x'.repeat(300),
    ]) {
      expect(sanitizeGeminiFunctionName(name)).toMatch(GEMINI_NAME_GRAMMAR);
    }
  });

  it('caps length at 128', () => {
    expect(sanitizeGeminiFunctionName(`${'x'.repeat(300)}@`)).toHaveLength(128);
  });

  it('is idempotent', () => {
    for (const name of [DRUM_SKILL, '2step', 'fine_name', 'a b c']) {
      const once = sanitizeGeminiFunctionName(name);
      expect(sanitizeGeminiFunctionName(once)).toBe(once);
    }
  });
});

describe('buildFunctionNameMapping', () => {
  it('round-trips every declared name', () => {
    const mapping = buildFunctionNameMapping(makeRequest());
    expect(mapping.toWire.size).toBe(3);
    for (const [original, wire] of mapping.toWire) {
      expect(wire).toMatch(GEMINI_NAME_GRAMMAR);
      expect(mapping.fromWire.get(wire)).toBe(original);
    }
  });

  it('disambiguates distinct names that sanitize identically', () => {
    const request = makeRequest({
      tools: [
        {
          functionDeclarations: [
            { name: 'a@b', description: '', parameters: { type: 'object', properties: {} } },
            { name: 'a_b', description: '', parameters: { type: 'object', properties: {} } },
          ],
        },
      ],
    });
    const mapping = buildFunctionNameMapping(request);
    const wireA = mapping.toWire.get('a@b');
    const wireB = mapping.toWire.get('a_b');
    expect(wireA).toBe('a_b');
    expect(wireB).toBe('a_b_2');
    expect(mapping.fromWire.get('a_b')).toBe('a@b');
    expect(mapping.fromWire.get('a_b_2')).toBe('a_b');
  });

  it('handles a request with no tools', () => {
    const mapping = buildFunctionNameMapping(makeRequest({ tools: undefined }));
    expect(mapping.toWire.size).toBe(0);
  });
});

describe('piContextFromToolUseRequest name mapping', () => {
  it('declares only grammar-valid names to the wire', () => {
    const context = piContextFromToolUseRequest(makeRequest(), 'gemini-3.1-pro-preview');
    const tools = context.tools as Tool[];
    expect(tools.map((t) => t.name)).toEqual([
      'plugin__signalsandsorcery_drum-generator_generate_drums',
      'plugin__signalsandsorcery_instrument-generator_generate_instrument',
      'dsl_generate_midi',
    ]);
    for (const t of tools) expect(t.name).toMatch(GEMINI_NAME_GRAMMAR);
  });

  it('rewrites history functionCall and functionResponse names consistently', () => {
    const request = makeRequest({
      contents: [
        { role: 'user', parts: [{ text: 'add some drums' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: DRUM_SKILL,
                args: { prompt: 'four on the floor' },
                thoughtSignature: 'sig-1',
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: DRUM_SKILL,
                response: { success: true },
              },
            },
          ],
        },
      ],
    });

    const context = piContextFromToolUseRequest(request, 'gemini-3.1-pro-preview');
    const assistant = context.messages.find((m) => m.role === 'assistant');
    const toolResult = context.messages.find((m) => m.role === 'toolResult');

    const call = (assistant as { content: ToolCall[] }).content[0];
    expect(call.name).toBe('plugin__signalsandsorcery_drum-generator_generate_drums');
    expect((call as { thoughtSignature?: string }).thoughtSignature).toBe('sig-1');

    const result = toolResult as unknown as { toolName: string; toolCallId: string };
    expect(result.toolName).toBe(call.name);
    expect(result.toolCallId).toBe(call.name);
  });

  it('sanitizes history names for tools no longer declared', () => {
    const request = makeRequest({
      tools: [
        {
          functionDeclarations: [
            { name: 'dsl_generate_midi', description: '', parameters: { type: 'object', properties: {} } },
          ],
        },
      ],
      contents: [
        {
          role: 'model',
          parts: [{ functionCall: { name: INSTRUMENT_SKILL, args: {} } }],
        },
      ],
    });
    const context = piContextFromToolUseRequest(request, 'gemini-3.1-pro-preview');
    const call = (context.messages[0] as { content: ToolCall[] }).content[0];
    expect(call.name).toMatch(GEMINI_NAME_GRAMMAR);
  });

  it('leaves valid names byte-identical (thoughtSignature replay safety)', () => {
    const request = makeRequest({
      contents: [
        { role: 'model', parts: [{ functionCall: { name: 'dsl_generate_midi', args: {} } }] },
      ],
    });
    const context = piContextFromToolUseRequest(request, 'gemini-3.1-pro-preview');
    const call = (context.messages[0] as { content: ToolCall[] }).content[0];
    expect(call.name).toBe('dsl_generate_midi');
  });
});

describe('toolUseResponseFromPI name mapping', () => {
  it('restores the registry name the executor dispatches on', () => {
    const request = makeRequest();
    const mapping = buildFunctionNameMapping(request);
    const message = makeAssistantMessage([
      {
        toolCall: {
          name: 'plugin__signalsandsorcery_drum-generator_generate_drums',
          args: { prompt: 'boom bap' },
          thoughtSignature: 'sig-2',
        },
      },
    ]);

    const response = toolUseResponseFromPI(message, mapping);
    const part = response.candidates[0].content.parts[0];
    expect(part.functionCall?.name).toBe(DRUM_SKILL);
    expect(part.functionCall?.args).toEqual({ prompt: 'boom bap' });
    expect(part.functionCall?.thoughtSignature).toBe('sig-2');
  });

  it('passes unmapped names through for normal error recovery', () => {
    const mapping = buildFunctionNameMapping(makeRequest());
    const message = makeAssistantMessage([
      { toolCall: { name: 'made_up_tool', args: {} } },
    ]);
    const response = toolUseResponseFromPI(message, mapping);
    expect(response.candidates[0].content.parts[0].functionCall?.name).toBe('made_up_tool');
  });

  it('stays backwards-compatible when no mapping is given', () => {
    const message = makeAssistantMessage([{ toolCall: { name: 'get_time', args: {} } }]);
    const response = toolUseResponseFromPI(message);
    expect(response.candidates[0].content.parts[0].functionCall?.name).toBe('get_time');
  });
});

describe('full round trip', () => {
  it('registry name → wire name → model reply → registry name', () => {
    const request = makeRequest();
    const mapping = buildFunctionNameMapping(request);
    const context = piContextFromToolUseRequest(request, 'gemini-3.1-pro-preview', mapping);

    // Everything Google validates is grammar-clean.
    for (const t of context.tools as Tool[]) {
      expect(t.name).toMatch(GEMINI_NAME_GRAMMAR);
    }

    // The model calls the wire name it saw in the declarations…
    const wireName = (context.tools as Tool[])[0].name;
    const reply = makeAssistantMessage([{ toolCall: { name: wireName, args: {} } }]);

    // …and the agent loop gets back the registry name.
    const response = toolUseResponseFromPI(reply, mapping);
    expect(response.candidates[0].content.parts[0].functionCall?.name).toBe(DRUM_SKILL);
  });
});

/**
 * `Context` carries only systemPrompt/messages/tools, so every generation
 * knob a caller sets on the Gemini-native request has to be re-homed onto
 * pi-ai's OPTIONS argument or it never reaches Google. It was silently
 * dropped before 2026-08-03 — most damagingly `toolConfig.mode: 'ANY'`,
 * which is what forces the generator plugins' schema-bearing `submit_*`
 * call. Without it Gemini runs AUTO, can answer in prose, and the plugin
 * burns a whole extra round-trip (ensemble throws, arp retries).
 */
describe('piOptionsFromToolUseRequest', () => {
  const base: LLMToolUseRequest = {
    model: 'gemini-3.1-pro-preview',
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  };

  it('maps generationConfig onto pi-ai option names', () => {
    const options = piOptionsFromToolUseRequest({
      ...base,
      generationConfig: { temperature: 0.85, maxOutputTokens: 16384 },
    });
    expect(options.temperature).toBe(0.85);
    // pi-ai calls it maxTokens; it becomes generationConfig.maxOutputTokens.
    expect(options.maxTokens).toBe(16384);
  });

  it("maps functionCallingConfig mode 'ANY' to toolChoice 'any'", () => {
    const options = piOptionsFromToolUseRequest({
      ...base,
      toolConfig: {
        functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['submit_arp'] },
      },
    });
    expect(options.toolChoice).toBe('any');
  });

  it.each([
    ['AUTO', 'auto'],
    ['NONE', 'none'],
  ] as const)('maps mode %s to toolChoice %s', (mode, expected) => {
    const options = piOptionsFromToolUseRequest({
      ...base,
      toolConfig: { functionCallingConfig: { mode } },
    });
    expect(options.toolChoice).toBe(expected);
  });

  it('omits thinking entirely when no level is requested', () => {
    // Meaningful absence: pi-ai then sends no thinkingConfig and Google
    // applies the model's own default (full dynamic thinking on Pro) — what
    // the ensemble plugin's joint counterpoint call wants.
    expect(piOptionsFromToolUseRequest(base).thinking).toBeUndefined();
    expect(
      piOptionsFromToolUseRequest({ ...base, generationConfig: { temperature: 0.5 } }).thinking
    ).toBeUndefined();
  });

  it('enables thinking at the requested level when one is set', () => {
    const options = piOptionsFromToolUseRequest({
      ...base,
      generationConfig: { thinkingLevel: 'LOW' },
    });
    expect(options.thinking).toEqual({ enabled: true, level: 'LOW' });
  });

  it('sets nothing at all for a bare request', () => {
    expect(piOptionsFromToolUseRequest(base)).toEqual({});
  });
});
