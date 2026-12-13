/**
 * LLM Types (shared)
 *
 * Provider and message types used across the app.
 */

// Single-provider: Gemini only. OpenAI/GPT (and the never-implemented
// groq/anthropic literals) were removed — we don't run multiple LLM providers.
export type LLMProvider = 'gemini';

export interface LLMConfig {
  provider: LLMProvider;
  apiKey: string;
  model?: string;
}

export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface LLMResponse {
  content: string | null;
  tool_calls?: ToolCall[];
  internal_tool_executions?: {
    tool: string;
    params: Record<string, unknown>;
    result: Record<string, unknown>;
    success: boolean;
    error?: string;
  }[];
  layerExecutions?: Array<{
    name: string;
    status: string;
    duration: number;
    input: string | null;
    output: string | null;
    success: boolean;
    errors: string[];
  }>;
}
