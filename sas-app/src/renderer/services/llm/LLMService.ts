import { Tool } from '../../../shared/mcp-types';
import { LLMConfig, Message, LLMResponse, LLMProviderInterface } from './types';
import { GeminiProvider } from './GeminiProvider';

export class LLMService {
  protected provider: LLMProviderInterface;
  protected config: LLMConfig;

  constructor(config: LLMConfig) {
    this.config = config;
    this.provider = this.createProvider(config);
  }

  private createProvider(config: LLMConfig): LLMProviderInterface {
    // Single-provider: Gemini only (OpenAI/GPT support removed).
    return new GeminiProvider(config.apiKey, config.model);
  }
  
  /**
   * Simple chat without tools
   */
  async chat(messages: Message[]): Promise<string> {
    const response = await this.provider.chatWithTools(messages, []);
    return response.content || '';
  }
  
  /**
   * Chat with LLM including tool support
   */
  async chatWithTools(
    messages: Message[], 
    tools: Tool[],
    systemPrompt?: string
  ): Promise<LLMResponse> {
    return this.provider.chatWithTools(messages, tools, systemPrompt);
  }
  
  /**
   * Test the LLM connection
   */
  async testConnection(): Promise<boolean> {
    return this.provider.testConnection();
  }
  
  /**
   * Get the maximum number of tools supported by the provider
   */
  getMaxTools(): number | null {
    return this.provider.getMaxTools();
  }
  
  /**
   * Get the default model for the provider
   */
  getDefaultModel(): string {
    return this.provider.getDefaultModel();
  }
  
  /**
   * Get the current provider name
   */
  getProvider(): string {
    return this.config.provider;
  }

  /**
   * Send a simple message and get a response (a convenience wrapper).
   */
  async sendMessage(
    message: string,
    context?: {
      tools?: Tool[];
      systemPrompt?: string;
      temperature?: number;
      maxTokens?: number;
      previousMessages?: Message[];
    }
  ): Promise<LLMResponse> {
    const messages: Message[] = [
      { role: 'user', content: message },
    ];
    return this.chatWithTools(messages, context?.tools || [], context?.systemPrompt);
  }
}