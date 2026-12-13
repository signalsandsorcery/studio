import { LLMProvider } from './llm/types';

export interface ValidationResult {
  isValid: boolean;
  error?: string;
}

export class APIKeyValidator {
  static async validateKey(provider: LLMProvider, apiKey: string): Promise<ValidationResult> {
    if (!apiKey || !apiKey.trim()) {
      return { isValid: false, error: 'API key is required' };
    }

    // Single-provider: Gemini only (OpenAI/GPT support removed). `provider` is
    // kept in the signature for call-site compatibility but is always 'gemini'.
    void provider;
    return this.validateGeminiKey(apiKey);
  }

  static async validateGeminiKey(apiKey: string): Promise<ValidationResult> {
    const trimmed = apiKey.trim();
    if (trimmed.length < 10) {
      return { isValid: false, error: 'API key is too short' };
    }
    return { isValid: true };
  }
}
