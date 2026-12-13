import { BaseProvider } from './BaseProvider';
import { Tool } from '../../../shared/mcp-types';
import { Message, LLMResponse } from './types';
import { getSystemPrompt } from './system-prompts';
import * as GatewayClient from '../api/gateway-client';
import { GEMINI_MODELS } from '../../../shared/config/llm-models';

export class GeminiProvider extends BaseProvider {
  // Note: apiKey parameter is kept for backward compatibility but not used
  // Authentication is now handled via Clerk JWT in the gateway client
  constructor(apiKey: string, model?: string) {
    super(apiKey, model);
  }

  getDefaultModel(): string {
    return GEMINI_MODELS.BEST;
  }

  getMaxTools(): number | null {
    // Gemini supports up to 128 tools per API call (similar to OpenAI)
    return 128;
  }

  async chatWithTools(
    messages: Message[],
    tools: Tool[],
    systemPrompt?: string
  ): Promise<LLMResponse> {
    // Use enhanced system prompt if tools are present and no custom prompt provided
    const enhancedPrompt = systemPrompt || (tools.length > 0
      ? getSystemPrompt({ hasTools: true, toolCount: tools.length })
      : undefined);

    const fullMessages = this.prepareMessages(messages, enhancedPrompt);

    // Gemini has a limit of 128 tools
    const maxTools = this.getMaxTools();
    const toolsToUse = maxTools && tools.length > maxTools
      ? tools.slice(0, maxTools)
      : tools;

    if (maxTools && tools.length > maxTools) {
      console.warn(`Gemini: Truncating tools from ${tools.length} to ${maxTools}`);
    }

    // Convert tools for future use (when tool calls support is added)
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const _llmTools = this.convertMCPToolsToFunctions(toolsToUse);

    try {
      const modelName = this.model || this.getDefaultModel();
      const isAdvancedModel = modelName.includes('2.5');

      // Convert messages to gateway format
      const gatewayMessages: GatewayClient.ChatMessage[] = fullMessages.map(msg => ({
        role: msg.role as 'system' | 'user' | 'assistant',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
      }));

      // Make request through Gemini gateway proxy
      const result = await GatewayClient.geminiChatCompletion({
        model: modelName,
        messages: gatewayMessages,
        temperature: isAdvancedModel ? 1.0 : 0.3,
        max_tokens: isAdvancedModel ? 32000 : 8000,
      });

      if (!result.success || !result.data) {
        throw new Error(result.error || 'Gemini chat completion failed');
      }

      const response = result.data;
      const choice = response.choices[0];

      // Log token usage for debugging
      console.log('[GeminiProvider] Token usage:', response.usage);
      console.log('[GeminiProvider] Tier info:', response.usage_info);

      return {
        content: choice.message.content,
        tool_calls: undefined // TODO: Add tool calls support when needed
      };
    } catch (error: unknown) {
      console.error('[GeminiProvider] Gateway API error:', error);

      // Parse gateway error messages
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      // Check if this is a token limit error (toast already shown by gateway-client)
      const tokenLimitError = GatewayClient.isTokenLimitError(errorMessage);
      if (tokenLimitError) {
        throw new Error('Daily token limit reached. Please try again later.');
      }

      // Handle other error types
      if (errorMessage.includes('Authentication expired')) {
        throw new Error('Session expired. Please log in again.');
      } else if (errorMessage.includes('No authentication')) {
        throw new Error('Not logged in. Please log in to use AI features.');
      } else if (errorMessage.includes('Network error')) {
        throw new Error('Network error. Please check your internet connection.');
      } else if (errorMessage.includes('503')) {
        throw new Error('Gemini service unavailable. Please try again later.');
      }

      throw new Error(`Gemini request failed: ${errorMessage}`);
    }
  }

  async testConnection(): Promise<boolean> {
    try {
      const response = await this.chatWithTools(
        [{ role: 'user', content: 'Say "hello" in one word' }],
        []
      );
      return !!response.content;
    } catch (error) {
      console.error('Gemini connection test failed:', error);
      return false;
    }
  }
}
