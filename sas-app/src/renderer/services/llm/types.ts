import { Tool } from '../../../shared/mcp-types';

// Single-provider: Gemini only (OpenAI/GPT support removed).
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
    params: any;
    result: any;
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

export interface LLMProviderInterface {
  chatWithTools(
    messages: Message[], 
    tools: Tool[],
    systemPrompt?: string
  ): Promise<LLMResponse>;
  
  testConnection(): Promise<boolean>;
  getDefaultModel(): string;
  getMaxTools(): number | null;
}