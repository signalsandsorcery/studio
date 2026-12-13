/**
 * Gemini 3.x function-calling compat layer.
 *
 * Why this file exists: Gemini's wire shape and contract have shifted at
 * least once per major version. Gemini 3 in particular requires that any
 * `thoughtSignature` returned on a `functionCall` be echoed verbatim on
 * the assistant turn that follows it, or the API rejects the next request
 * with HTTP 400 "function response turn comes immediately after a function
 * call turn". Older models leave the field undefined; newer models will
 * likely change the shape again.
 *
 * Keeping the shim isolated means:
 *   - `gateway-client.ts` doesn't need to know the protocol details — it
 *     just calls `piContextFromToolUseRequest` / `toolUseResponseFromPI`.
 *   - When Gemini 4 lands, we add `gemini-4-shim.ts` next to this file
 *     and switch the gateway-client to dispatch by model id, without
 *     touching the rest of the agent stack.
 *   - The smoke-load gate (`pi-ai-loader`) can include a basic
 *     round-trip per model on bumps.
 *
 * Do NOT inline these helpers back into `gateway-client.ts` — the
 * separation is the whole point. Resolves C-7 from
 * `docs/chat-cli-architecture.md`.
 */

import type {
  LLMToolUseRequest,
  LLMToolUseResponse,
  LLMPart,
  LLMContent,
} from '../../shared/types/plugin-sdk.types';
import type {
  AssistantMessage,
  Context,
  Message,
  Tool,
  TextContent,
  ToolCall,
} from './pi-ai-loader';

// ---------------------------------------------------------------------------
// Function-name wire compat.
//
// Gemini rejects the WHOLE request with HTTP 400 INVALID_ARGUMENT when any
// `tools[].functionDeclarations[].name` fails validation. Its documented
// grammar is `^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$`, but the validator also
// enforces UNDOCUMENTED rules beyond it — observed in production:
// "Function name contains more than one colon". So we don't ride the
// documented charset; we normalize to plain identifier names
// (`[A-Za-z0-9_-]`), the conservative subset every provider (Gemini,
// OpenAI, Anthropic) accepts and the only class Google's own samples use.
//
// Registry tool names minted from plugin skills
// (`plugin:<pluginId>:<skillId>`, e.g.
// `plugin:@signalsandsorcery/drum-generator:generate_drums`) embed `:`,
// `@` and `/`, so they must be rewritten at this boundary — and reversed
// on the way back so the agent loop and tool executor only ever see real
// registry names. The transform is deterministic, which keeps Gemini-3
// thoughtSignature replays byte-stable across turns (the same registry
// name always re-sanitizes to the same wire name the model originally
// saw).
// ---------------------------------------------------------------------------

const VALID_WIRE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

/** Map of registry tool names to Gemini-safe wire names (and back). */
export interface FunctionNameMapping {
  toWire: Map<string, string>;
  fromWire: Map<string, string>;
}

/** Rewrite a single tool name into the conservative wire grammar. Idempotent. */
export function sanitizeGeminiFunctionName(name: string): string {
  if (VALID_WIRE_NAME.test(name)) return name;
  let safe = name.replace(/[^A-Za-z0-9_-]/g, '_');
  if (!/^[A-Za-z_]/.test(safe)) safe = `_${safe}`;
  return safe.slice(0, 128);
}

/**
 * Build the bidirectional name map for one request from its declared tools.
 * Distinct registry names that sanitize to the same wire name are
 * disambiguated with a numeric suffix in declaration order, so the result
 * is stable for a given tool surface.
 */
export function buildFunctionNameMapping(
  request: LLMToolUseRequest
): FunctionNameMapping {
  const toWire = new Map<string, string>();
  const fromWire = new Map<string, string>();
  for (const tool of request.tools ?? []) {
    for (const fd of tool.functionDeclarations) {
      if (toWire.has(fd.name)) continue;
      const base = sanitizeGeminiFunctionName(fd.name);
      let wire = base;
      for (let n = 2; fromWire.has(wire); n++) {
        wire = `${base.slice(0, 120)}_${n}`;
      }
      toWire.set(fd.name, wire);
      fromWire.set(wire, fd.name);
    }
  }
  return { toWire, fromWire };
}

/**
 * pi-ai `GoogleOptions` subset we derive from a Gemini-native request.
 *
 * These are the knobs that live on the REQUEST in Gemini's wire shape but on
 * the OPTIONS argument in pi-ai's — `Context` carries only systemPrompt /
 * messages / tools. Anything not mapped here never reaches Google.
 */
export interface PiGoogleCallOptions {
  temperature?: number;
  maxTokens?: number;
  toolChoice?: 'auto' | 'none' | 'any';
  thinking?: { enabled: boolean; level?: 'LOW' | 'HIGH'; budgetTokens?: number };
}

/**
 * Map a request's `generationConfig` / `toolConfig` onto pi-ai's options.
 *
 * Why this exists (2026-08-03): `piContextFromToolUseRequest` returns only
 * `{systemPrompt, messages, tools}`, so every caller-supplied `temperature`,
 * `maxOutputTokens` and `toolConfig` was being dropped on the floor — the
 * generator plugins' `mode: 'ANY'` in particular, which is what FORCES the
 * schema-bearing `submit_*` call. Without it pi-ai leaves `toolConfig`
 * undefined (`providers/google.js`), Gemini falls back to AUTO, and a reply
 * that comes back as prose costs a whole extra round-trip (ensemble throws,
 * arp retries).
 *
 * `thinking` has no Gemini-native request analogue, so it rides on our own
 * `generationConfig.thinkingLevel` extension. Leaving it unset is meaningful:
 * pi-ai then emits no `thinkingConfig` and Google applies the model's own
 * default (full dynamic thinking on Pro) — which is what the joint
 * counterpoint call in the ensemble plugin wants.
 */
export function piOptionsFromToolUseRequest(
  request: LLMToolUseRequest
): PiGoogleCallOptions {
  const options: PiGoogleCallOptions = {};

  const gen = request.generationConfig;
  if (gen?.temperature !== undefined) options.temperature = gen.temperature;
  if (gen?.maxOutputTokens !== undefined) options.maxTokens = gen.maxOutputTokens;
  if (gen?.thinkingLevel !== undefined) {
    options.thinking = { enabled: true, level: gen.thinkingLevel };
  }

  // `allowedFunctionNames` has no pi-ai equivalent; ANY still forces *some*
  // tool call, which is the property the generator plugins depend on (they
  // declare exactly one tool).
  const mode = request.toolConfig?.functionCallingConfig?.mode;
  if (mode === 'ANY') options.toolChoice = 'any';
  else if (mode === 'NONE') options.toolChoice = 'none';
  else if (mode === 'AUTO') options.toolChoice = 'auto';

  return options;
}

/**
 * Convert Gemini-native `LLMToolUseRequest` into pi-ai's `Context` shape.
 *
 * NOTE: `Context` carries no generation settings — see
 * {@link piOptionsFromToolUseRequest} for temperature / maxOutputTokens /
 * toolConfig, which must be passed as pi-ai call OPTIONS or they are lost.
 *
 * The two sensitive bits:
 *  - Tool-result alternation: pi-ai surfaces a `toolResult` message per
 *    function response. Gemini's wire shape doesn't carry per-call ids on
 *    tool results, so we use the function name as the correlation key.
 *  - `thoughtSignature` round-trip: spread it back into the toolCall when
 *    present (Gemini 3+ requires it; older models leave the field
 *    undefined, and we don't fabricate one).
 */
export function piContextFromToolUseRequest(
  request: LLMToolUseRequest,
  modelId: string,
  mapping?: FunctionNameMapping
): Context {
  // Every name crossing the wire (declarations, history functionCalls, and
  // the functionResponse correlation keys) goes through the same mapping so
  // call/response pairs stay aligned from Gemini's point of view. History
  // can reference tools no longer declared (surface changed mid-session);
  // those fall back to the pure transform.
  const names = mapping ?? buildFunctionNameMapping(request);
  const wireName = (name: string): string =>
    names.toWire.get(name) ?? sanitizeGeminiFunctionName(name);

  const messages: Message[] = [];

  for (const content of request.contents) {
    if (content.role === 'user') {
      const textParts: string[] = [];
      const toolResultParts = content.parts.filter(
        (p): p is LLMPart & { functionResponse: NonNullable<LLMPart['functionResponse']> } =>
          Boolean(p.functionResponse)
      );

      for (const part of content.parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          textParts.push(part.text);
        }
      }

      for (const part of toolResultParts) {
        const fr = part.functionResponse;
        const wire = wireName(fr.name);
        messages.push({
          role: 'toolResult',
          toolCallId: wire,
          toolName: wire,
          content: [{ type: 'text', text: JSON.stringify(fr.response) }],
          isError: false,
          timestamp: Date.now(),
        });
      }

      if (textParts.length > 0) {
        messages.push({
          role: 'user',
          content: textParts.join('\n'),
          timestamp: Date.now(),
        });
      }
    } else if (content.role === 'model') {
      const piContent: (TextContent | ToolCall)[] = [];
      for (const part of content.parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          piContent.push({ type: 'text', text: part.text });
        } else if (part.functionCall) {
          // Echo `thoughtSignature` back verbatim when present. Gemini 3+
          // returns it on every functionCall and rejects subsequent turns
          // with HTTP 400 if it's not replayed in the assistant history.
          piContent.push({
            type: 'toolCall',
            id: `tc-${Math.random().toString(36).slice(2)}`,
            name: wireName(part.functionCall.name),
            arguments: part.functionCall.args,
            ...(part.functionCall.thoughtSignature !== undefined && {
              thoughtSignature: part.functionCall.thoughtSignature,
            }),
          });
        }
      }
      messages.push({
        role: 'assistant',
        content: piContent,
        api: 'google-generative-ai',
        provider: 'google',
        model: modelId,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'stop',
        timestamp: Date.now(),
      });
    }
  }

  // Gemini's JSON Schema `parameters` is a structural superset of TypeBox's
  // TSchema for the shapes we use, and pi-ai forwards it verbatim to Google.
  const tools: Tool[] | undefined = request.tools?.flatMap((t) =>
    t.functionDeclarations.map((fd) => ({
      name: wireName(fd.name),
      description: fd.description,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      parameters: fd.parameters as any,
    }))
  );

  const systemPrompt = request.systemInstruction?.parts
    .map((p) => p.text)
    .filter((s): s is string => typeof s === 'string')
    .join('\n');

  return {
    ...(systemPrompt && { systemPrompt }),
    messages,
    ...(tools && tools.length > 0 && { tools }),
  };
}

/**
 * Convert pi-ai's `AssistantMessage` back to Gemini-native
 * `LLMToolUseResponse`. The reverse of `piContextFromToolUseRequest`.
 *
 * Preserves `thoughtSignature` on every emitted `functionCall` so the
 * AgentLoop can echo it on the next iteration — non-negotiable for
 * Gemini 3.x.
 */
export function toolUseResponseFromPI(
  message: AssistantMessage,
  mapping?: FunctionNameMapping
): LLMToolUseResponse {
  const parts: LLMPart[] = [];
  for (const c of message.content) {
    if (c.type === 'text') {
      parts.push({ text: c.text });
    } else if (c.type === 'toolCall') {
      parts.push({
        functionCall: {
          // The model calls the sanitized wire name; hand the agent loop the
          // real registry name so the executor can dispatch it. Unmapped
          // names (model improvised) pass through for normal error recovery.
          name: mapping?.fromWire.get(c.name) ?? c.name,
          args: (c.arguments || {}) as Record<string, unknown>,
          ...(c.thoughtSignature !== undefined && {
            thoughtSignature: c.thoughtSignature,
          }),
        },
      });
    }
    // ThinkingContent is intentionally dropped — Gemini-native shape doesn't
    // expose it on the response, and the chat-plugin agent loop doesn't
    // consume it.
  }

  const candidateContent: LLMContent = {
    role: 'model',
    parts,
  };

  const finishReason =
    message.stopReason === 'length'
      ? 'MAX_TOKENS'
      : message.stopReason === 'aborted'
        ? 'CANCELLED'
        : message.stopReason === 'error'
          ? 'OTHER'
          : 'STOP';

  return {
    candidates: [
      {
        content: candidateContent,
        finishReason,
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: message.usage.input,
      candidatesTokenCount: message.usage.output,
      totalTokenCount: message.usage.totalTokens,
    },
  };
}
