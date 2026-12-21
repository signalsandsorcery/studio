/**
 * Shared types for gateway client communication
 * Used by both main process and renderer process gateway clients
 */

/**
 * Token usage information returned with every API response
 * Tracks daily and monthly token consumption against tier limits
 */
export interface TokenUsageInfo {
  tier: string;
  tier_display_name: string;
  daily_used: number;
  daily_limit: number;
  daily_remaining: number;
  monthly_used: number;
  monthly_limit: number;
  monthly_remaining: number;
  daily_requests: number;
  monthly_requests: number;
}

/**
 * Chat message for OpenAI-compatible chat completion
 */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * JSON Schema definition for structured output
 */
export interface JsonSchemaDefinition {
  /** Name of the schema (used for identification) */
  name: string;
  /** Optional description of what the schema represents */
  description?: string;
  /** The JSON Schema object defining the structure */
  schema: Record<string, unknown>;
  /** If true, model must strictly follow the schema (no extra fields) */
  strict?: boolean;
}

/**
 * Response format configuration for structured outputs
 */
export interface ResponseFormat {
  /** Output format type */
  type: 'json_object' | 'json_schema' | 'text';
  /** JSON Schema definition (required when type is 'json_schema') */
  json_schema?: JsonSchemaDefinition;
}

/**
 * Request payload for chat completion
 * Model parameter allows selection of different LLM models
 */
export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  max_tokens?: number;  // Legacy parameter (pre-GPT-5 models)
  max_completion_tokens?: number;  // New parameter (GPT-5+ models)
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  stop?: string[];
  /** Response format for structured outputs (JSON mode or JSON Schema) */
  response_format?: ResponseFormat;
  /**
   * Gemini thinking depth (`minimal|low|medium|high`). Forwarded by the
   * gateway as `ThinkingConfig(thinking_level=…)` for thinking-capable
   * models, ignored for the rest. Omit = Google's own default.
   */
  thinking_level?: 'minimal' | 'low' | 'medium' | 'high';
}

/**
 * Response from OpenAI-compatible chat completion
 * Includes token usage and tier tracking information
 */
export interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    message: ChatMessage;
    finish_reason: string;
    index: number;
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
  usage_info: TokenUsageInfo;
}

/**
 * Coarse failure category for the user-profile fetch. Drives the signup
 * gate: 'no_token' / 'auth' mean genuinely signed out (gate shows);
 * 'unreachable' means the gateway couldn't be consulted (offline launch must
 * NOT lock a token-holder out of the app).
 */
export type ProfileFetchFailureCategory = 'no_token' | 'auth' | 'unreachable';

/**
 * Generic API response wrapper (used by renderer process)
 */
export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
  /** Set on gateway:get-user failures; see ProfileFetchFailureCategory. */
  errorCategory?: ProfileFetchFailureCategory;
  /** S-610: set on auth:clerk-login failures (AUTH_SUPERSEDED / AUTH_CANCELLED are not failures). */
  code?: string;
}

/**
 * Token limit error with detailed usage information
 */
export interface TokenLimitError {
  isTokenLimit: true;
  usageInfo: TokenUsageInfo;
  message: string;
}

/**
 * Gateway user profile
 */
export interface GatewayUser {
  studio_diagnostics_enabled?: boolean;
  id: string;
  clerk_user_id: string;
  email: string | null;
  plan: string;
  status: string;
  created_at: string;
  updated_at: string;
}

/**
 * Gateway API endpoint URLs
 */
export const GATEWAY_URL = 'https://sas-gateway.fly.dev' as const;

export const GATEWAY_ENDPOINTS = {
  CHAT_COMPLETION: '/v1/openai/chat/completions',
  GEMINI_CHAT_COMPLETION: '/v1/gemini/chat/completions',
  USER_PROFILE: '/v1/me',
  USER_USAGE: '/v1/me/usage',
  LYRIA_GENERATE: '/v1/lyria/generate',
  EMBED_TEXT: '/v1/embed/text',
} as const;

/** Response shape of POST /v1/embed/text (semantic patch search query embeddings). */
export interface EmbedTextResponse {
  /** Embedding model id — must match the installed patch-index pack's manifest. */
  model: string;
  dims: number;
  vectors: number[][];
}

/**
 * Build the path for Gemini's native generateContent passthrough endpoint.
 * Used by `host.generateWithLLMTools` and any client that wants the Gemini-
 * native shape (function calling, structured tool-use). The gateway adds
 * Clerk JWT auth, central API key, and token tracking; the body is forwarded
 * verbatim to Google.
 */
export function geminiNativeGenerateContentPath(model: string): string {
  return `/v1/gemini/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

/**
 * Build the path for Gemini's native streaming-generateContent passthrough.
 *
 * The @google/genai SDK targets this whenever a caller invokes
 * `models.generateContentStream(...)`. pi-ai's google provider always picks
 * the streaming path, so the gateway exposes this alongside the non-streaming
 * `:generateContent` route. The gateway streams upstream chunks back verbatim
 * (SSE when the caller passes `?alt=sse`, JSON-array otherwise) and tracks
 * usage best-effort from the trailing `usageMetadata` event.
 */
export function geminiNativeStreamGenerateContentPath(model: string): string {
  return `/v1/gemini/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`;
}
