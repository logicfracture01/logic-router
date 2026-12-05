export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<Record<string, unknown>>;
  name?: string;
  tool_calls?: Array<Record<string, unknown>>;
  tool_call_id?: string;
}
export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  tools?: Array<Record<string, unknown>>;
  response_format?: { type: 'text' | 'json_object' };
  [key: string]: unknown;
}
export interface ChatResponse {
  id: string;
  object: string;
  model: string;
  choices: Array<{ index: number; message: ChatMessage; finish_reason: string }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; provider?: string };
  [key: string]: unknown;
}
export interface StreamChunk {
  id: string;
  choices: Array<{ index: number; delta: Partial<ChatMessage>; finish_reason: string | null }>;
  [key: string]: unknown;
}
export interface RouterClientOptions {
  baseUrl?: string;
  apiKey?: string;
  timeout?: number;
  headers?: Record<string, string>;
}
export interface RouterClient {
  baseUrl: string;
  request<T = unknown>(path: string, opts?: { method?: string; body?: unknown; signal?: AbortSignal; raw?: boolean }): Promise<T>;
  chat(body: ChatRequest, opts?: { signal?: AbortSignal }): Promise<ChatResponse>;
  complete(prompt: string, opts?: { model?: string; system?: string }): Promise<string>;
  stream(body: ChatRequest, opts?: { signal?: AbortSignal }): AsyncGenerator<StreamChunk>;
  models(): Promise<{ object: string; data: Array<{ id: string }> }>;
  status(): Promise<Record<string, unknown>>;
  explain(q: string, model?: string): Promise<Record<string, unknown>>;
  usage(): Promise<Record<string, unknown>>;
  cache(): Promise<Record<string, unknown>>;
}
export function createRouterClient(opts?: RouterClientOptions): RouterClient;
