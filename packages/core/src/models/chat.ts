// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * OpenAI-compatible chat client with llama.cpp extensions (grammar,
 * cache_prompt, chat_template_kwargs, timings). Used for the bundled
 * llama-server and for a user-configured endpoint or provider (§5.10).
 */

import { apiUrl } from '@wayward/protocol';

export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ContentPart[];
}

export interface ChatRequest {
  messages: ChatMessage[];
  grammar?: string;
  maxTokens: number;
  temperature?: number;
  thinking?: boolean;
  stop?: string[];
  signal?: AbortSignal;
  /**
   * The conversation this call belongs to (`newChatSession()`), stable for a
   * whole task. Sent to gateways that route and cache by it (OpenCode Zen and
   * Go); a call without one gets a fresh id there.
   */
  session?: string;
  /** Streams visible content as it arrives. */
  onText?: (delta: string, soFar: string) => void;
}

export interface ChatTimings {
  promptTokens: number;
  promptMs: number;
  /** Tokens actually evaluated (prompt minus cache hits). */
  promptEvaluated: number;
  predictedTokens: number;
  predictedMs: number;
  totalMs: number;
  firstTokenMs: number | null;
}

export interface ChatResponse {
  text: string;
  reasoning: string;
  finishReason: string | null;
  timings: ChatTimings;
}

export interface ChatEndpoint {
  url: string; // base, e.g. http://127.0.0.1:8123
  apiKey?: string;
  model?: string;
  /** True for llama-server: send grammar/cache_prompt/kwargs. */
  llamaExtensions: boolean;
  /** `User-Agent`, e.g. `Wayward/0.1.0`. Some gateways (OpenCode Go) want the client named, not the HTTP library. */
  userAgent?: string;
}

const SESSION_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * A new conversation id in OpenCode's own form: `ses_` and 26 characters (12
 * hex digits of time, 14 random). Random per task; it names no user or Mac.
 */
export function newChatSession(now = Date.now()): string {
  const time = (BigInt(now) * 0x1000n).toString(16).padStart(12, '0').slice(-12);
  const bytes = crypto.getRandomValues(new Uint8Array(14));
  return `ses_${time}${Array.from(bytes, (b) => SESSION_CHARS[b % 62]).join('')}`;
}

/**
 * OpenCode Zen and Go (opencode.ai) take a stable session id on every chat
 * request in `x-opencode-session`; Go refuses requests without one. See
 * https://opencode.ai/docs/console/harnesses (Sessions) and /docs/console/go.
 */
export function wantsOpenCodeSession(url: string): boolean {
  try {
    const host = new URL(url.trim()).hostname.toLowerCase();
    return host === 'opencode.ai' || host.endsWith('.opencode.ai');
  } catch {
    return false;
  }
}

export class ChatError extends Error {
  status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.name = 'ChatError';
    this.status = status;
  }
}

/**
 * Room for a cloud model's reply. Most hosted models now reason before they
 * answer, and the reasoning counts against `max_tokens`: with the 220 tokens a
 * local turn gets, DeepSeek V4 (thinking on by default) spent them all
 * thinking and wrote no action. Only tokens actually written are billed.
 */
export const ENDPOINT_MIN_TOKENS = 8192;

/**
 * The request fields that turn a provider's reasoning off, by API host or
 * model family, or null when none is known. Documented forms: DeepSeek, Z.ai
 * (GLM) and Moonshot (Kimi) take `thinking: { type: 'disabled' }`, Qwen
 * `enable_thinking: false`, OpenRouter `reasoning: { enabled: false }`.
 * OpenCode Zen and Go pass a model's own fields on to it.
 */
export function thinkingOffFields(url: string, model: string | undefined): Record<string, unknown> | null {
  let host = '';
  try {
    host = new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
  const m = (model ?? '').toLowerCase().replace(/^.*\//, '');
  if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) return { reasoning: { enabled: false } };
  if (host.endsWith('deepseek.com') || host.endsWith('z.ai') || host.endsWith('bigmodel.cn') || host.endsWith('moonshot.ai') || host.endsWith('moonshot.cn')) return { thinking: { type: 'disabled' } };
  if (host.includes('dashscope')) return { enable_thinking: false };
  if (!wantsOpenCodeSession(url)) return null;
  if (/^(deepseek|glm|kimi)/.test(m)) return { thinking: { type: 'disabled' } };
  if (/^qwen/.test(m)) return { enable_thinking: false };
  return null;
}

/** url|model pairs that refused the thinking-off fields once: not sent to them again this run. */
const refusedThinkingOff = new Set<string>();

/** Moves a leading `<think>…</think>` block (some models inline their reasoning) out of the reply. */
export function splitThink(text: string): { text: string; reasoning: string } {
  const m = /^\s*<think>([\s\S]*?)(?:<\/think>|$)/.exec(text);
  if (!m) return { text, reasoning: '' };
  return { text: text.slice(m[0].length).replace(/^\s+/, ''), reasoning: m[1].trim() };
}

export async function chat(endpoint: ChatEndpoint, req: ChatRequest): Promise<ChatResponse> {
  const started = performance.now();
  const body: Record<string, unknown> = {
    model: endpoint.model ?? 'pilot',
    messages: req.messages,
    max_tokens: endpoint.llamaExtensions ? req.maxTokens : Math.max(req.maxTokens, ENDPOINT_MIN_TOKENS),
    temperature: req.temperature ?? 0,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (req.stop) body.stop = req.stop;
  if (endpoint.llamaExtensions) {
    body.cache_prompt = true;
    body.top_k = 20;
    body.top_p = 0.95;
    if (req.grammar) body.grammar = req.grammar;
    body.chat_template_kwargs = { enable_thinking: req.thinking ?? false };
    body.timings_per_token = false;
  }
  const refusalKey = `${endpoint.url}|${endpoint.model ?? ''}`;
  const off = !endpoint.llamaExtensions && !req.thinking && !refusedThinkingOff.has(refusalKey) ? thinkingOffFields(endpoint.url, endpoint.model) : null;
  const headers = {
    'content-type': 'application/json',
    ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}),
    ...(endpoint.userAgent ? { 'user-agent': endpoint.userAgent } : {}),
    ...(wantsOpenCodeSession(endpoint.url) ? { 'x-opencode-session': req.session ?? newChatSession() } : {}),
  };
  const post = (fields: Record<string, unknown>) => fetch(apiUrl(endpoint.url, 'chat/completions'), { method: 'POST', headers, body: JSON.stringify({ ...body, ...fields }), signal: req.signal });
  let res = await post(off ?? {});
  // A provider that rejects the thinking-off fields (400/422): ask again without them, and stop sending them.
  if (off && (res.status === 400 || res.status === 422)) {
    await res.text().catch(() => '');
    refusedThinkingOff.add(refusalKey);
    res = await post({});
  }
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    throw new ChatError(`chat ${res.status}: ${detail.slice(0, 400)}`, res.status);
  }

  let text = '';
  let reasoning = '';
  let finishReason: string | null = null;
  let firstTokenMs: number | null = null;
  let usage: { prompt_tokens?: number; completion_tokens?: number } = {};
  let timings: Record<string, number> = {};
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      let json: any;
      try {
        json = JSON.parse(data);
      } catch {
        continue;
      }
      if (json.error) throw new ChatError(String(json.error.message ?? json.error), null);
      if (json.timings) timings = json.timings;
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta ?? {};
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
      if (typeof delta.content === 'string' && delta.content) {
        if (firstTokenMs === null) firstTokenMs = performance.now() - started;
        text += delta.content;
        req.onText?.(delta.content, text);
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  const inline = splitThink(text);
  if (inline.reasoning) {
    text = inline.text;
    reasoning = reasoning ? `${reasoning}\n${inline.reasoning}` : inline.reasoning;
  }
  const promptTokens = usage.prompt_tokens ?? timings.prompt_n ?? 0;
  return {
    text,
    reasoning,
    finishReason,
    timings: {
      promptTokens: (timings.cache_n ?? 0) + (timings.prompt_n ?? promptTokens),
      promptEvaluated: timings.prompt_n ?? promptTokens,
      promptMs: timings.prompt_ms ?? 0,
      predictedTokens: timings.predicted_n ?? usage.completion_tokens ?? 0,
      predictedMs: timings.predicted_ms ?? 0,
      totalMs: performance.now() - started,
      firstTokenMs,
    },
  };
}
