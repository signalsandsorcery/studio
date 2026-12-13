import { Tool } from '../../../shared/mcp-types';
import { LLMProviderInterface, Message, LLMResponse } from './types';

export abstract class BaseProvider implements LLMProviderInterface {
  protected apiKey: string;
  protected model?: string;

  constructor(apiKey: string, model?: string) {
    this.apiKey = apiKey;
    this.model = model;
  }

  abstract chatWithTools(
    messages: Message[], 
    tools: Tool[],
    systemPrompt?: string
  ): Promise<LLMResponse>;

  abstract testConnection(): Promise<boolean>;
  abstract getDefaultModel(): string;
  abstract getMaxTools(): number | null;

  /**
   * Convert MCP tools to LLM function format
   */
  protected convertMCPToolsToFunctions(tools: Tool[]): any[] {
    return tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema || { type: 'object', properties: {} }
      }
    }));
  }

  /**
   * Prepare messages with system prompt
   */
  protected prepareMessages(messages: Message[], systemPrompt?: string): Message[] {
    return systemPrompt 
      ? [{ role: 'system' as const, content: systemPrompt }, ...messages]
      : messages;
  }
}