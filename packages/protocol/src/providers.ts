// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
/**
 * Model providers Wayward can set up in one click (Settings › Models). Each
 * speaks OpenAI's chat completions API, so it is an ordinary endpoint
 * (`Settings.endpoint`) with the address filled in.
 *
 * `url` is the API base as the OpenAI SDK takes it: `chat/completions` and
 * `models` go right after it (see `apiUrl`). `keyRef` names the stored key;
 * it is also the environment variable that holds the key for the CLI.
 * `model` is a starting suggestion only: Settings lists the provider's own
 * models once a key is in. Check these against each provider's docs when
 * they change.
 */

export interface ProviderPreset {
  id: string;
  name: string;
  /** One line under the button. */
  blurb: string;
  url: string;
  /** Environment variable and stored-key name. Empty for local servers that need no key. */
  keyRef: string;
  /** Where to create a key (opened in the browser). */
  keyPage?: string;
  /** A model to start with, or '' to pick from the list. */
  model: string;
  /** Runs on this computer or the local network: nothing leaves it. */
  local?: boolean;
}

export const PROVIDERS: readonly ProviderPreset[] = [
  { id: 'opencode-zen', name: 'OpenCode Zen', blurb: 'Pay as you go, many models, one key', url: 'https://opencode.ai/inference/openai/v1', keyRef: 'OPENCODE_API_KEY', keyPage: 'https://opencode.ai/console', model: 'kimi-k3' },
  { id: 'opencode-go', name: 'OpenCode Go', blurb: 'Monthly plan for open models', url: 'https://opencode.ai/inference/go/openai/v1', keyRef: 'OPENCODE_API_KEY', keyPage: 'https://opencode.ai/console/go', model: 'kimi-k3' },
  { id: 'openrouter', name: 'OpenRouter', blurb: 'Hundreds of models, one key', url: 'https://openrouter.ai/api/v1', keyRef: 'OPENROUTER_API_KEY', keyPage: 'https://openrouter.ai/settings/keys', model: '' },
  { id: 'deepseek', name: 'DeepSeek', blurb: 'DeepSeek V4, low prices', url: 'https://api.deepseek.com/v1', keyRef: 'DEEPSEEK_API_KEY', keyPage: 'https://platform.deepseek.com/api_keys', model: 'deepseek-v4-pro' },
  { id: 'openai', name: 'OpenAI', blurb: 'GPT models', url: 'https://api.openai.com/v1', keyRef: 'OPENAI_API_KEY', keyPage: 'https://platform.openai.com/api-keys', model: '' },
  { id: 'anthropic', name: 'Anthropic', blurb: 'Claude, through its OpenAI-compatible API', url: 'https://api.anthropic.com/v1', keyRef: 'ANTHROPIC_API_KEY', keyPage: 'https://console.anthropic.com/settings/keys', model: 'claude-sonnet-5-5' },
  { id: 'gemini', name: 'Google Gemini', blurb: 'Gemini, through its OpenAI-compatible API', url: 'https://generativelanguage.googleapis.com/v1beta/openai', keyRef: 'GEMINI_API_KEY', keyPage: 'https://aistudio.google.com/apikey', model: '' },
  { id: 'xai', name: 'xAI', blurb: 'Grok models', url: 'https://api.x.ai/v1', keyRef: 'XAI_API_KEY', keyPage: 'https://console.x.ai', model: '' },
  { id: 'groq', name: 'Groq', blurb: 'Very fast open models', url: 'https://api.groq.com/openai/v1', keyRef: 'GROQ_API_KEY', keyPage: 'https://console.groq.com/keys', model: '' },
  { id: 'cerebras', name: 'Cerebras', blurb: 'Very fast open models', url: 'https://api.cerebras.ai/v1', keyRef: 'CEREBRAS_API_KEY', keyPage: 'https://cloud.cerebras.ai', model: '' },
  { id: 'mistral', name: 'Mistral', blurb: 'Mistral models, hosted in Europe', url: 'https://api.mistral.ai/v1', keyRef: 'MISTRAL_API_KEY', keyPage: 'https://console.mistral.ai/api-keys', model: '' },
  { id: 'together', name: 'Together AI', blurb: 'Open models', url: 'https://api.together.xyz/v1', keyRef: 'TOGETHER_API_KEY', keyPage: 'https://api.together.ai/settings/api-keys', model: '' },
  { id: 'fireworks', name: 'Fireworks', blurb: 'Open models', url: 'https://api.fireworks.ai/inference/v1', keyRef: 'FIREWORKS_API_KEY', keyPage: 'https://fireworks.ai/account/api-keys', model: '' },
  { id: 'moonshot', name: 'Moonshot (Kimi)', blurb: 'Kimi models', url: 'https://api.moonshot.ai/v1', keyRef: 'MOONSHOT_API_KEY', keyPage: 'https://platform.moonshot.ai/console/api-keys', model: '' },
  { id: 'zai', name: 'Z.ai (GLM)', blurb: 'GLM models', url: 'https://api.z.ai/api/paas/v4', keyRef: 'ZAI_API_KEY', keyPage: 'https://z.ai/manage-apikey/apikey-list', model: '' },
  { id: 'lmstudio', name: 'LM Studio', blurb: 'On this computer or your network', url: 'http://localhost:1234/v1', keyRef: '', model: '', local: true },
  { id: 'ollama', name: 'Ollama', blurb: 'On this computer or your network', url: 'http://localhost:11434/v1', keyRef: '', model: '', local: true },
];

export function providerById(id: string | undefined | null): ProviderPreset | undefined {
  return id ? PROVIDERS.find((p) => p.id === id) : undefined;
}

/** A stored-key name: an environment-variable-like word (A–Z, 0–9, _), at most 64 characters. */
export function validKeyRef(ref: unknown): ref is string {
  return typeof ref === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(ref);
}

/**
 * The URL of an OpenAI API route under an endpoint address. An address with a
 * path is an API base, as the OpenAI SDK takes it (`https://openrouter.ai/api/v1`
 * → `…/api/v1/chat/completions`). A bare host gets `/v1` first, as it always did
 * (`http://studio.local:1234` → `…/v1/chat/completions`). A full route pasted as
 * the address is used as it is.
 */
export function apiUrl(base: string, route: 'chat/completions' | 'models'): string {
  let u: URL;
  try {
    u = new URL(base.trim());
  } catch {
    return `${base.replace(/\/+$/, '')}/v1/${route}`;
  }
  let p = u.pathname.replace(/\/+$/, '');
  p = p.replace(/\/(chat\/completions|models)$/, '');
  u.pathname = `${p || '/v1'}/${route}`;
  u.search = '';
  u.hash = '';
  return u.toString();
}
