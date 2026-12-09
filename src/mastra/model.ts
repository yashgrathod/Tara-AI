import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

export type SupportedProvider = 'google' | 'groq' | 'ollama';

export interface ResolvedModelConfig {
  provider: SupportedProvider;
  modelId: string;
  model: any;
}

const DEFAULT_MODELS: Record<SupportedProvider, string> = {
  google: 'gemini-2.5-flash',
  groq: 'openai/gpt-oss-120b',
  ollama: 'qwen2.5:7b',
};

function parseProvider(raw?: string): SupportedProvider | null {
  const normalized = (raw || '').trim().toLowerCase();
  if (normalized === 'google' || normalized === 'gemini') return 'google';
  if (normalized === 'groq') return 'groq';
  if (normalized === 'ollama') return 'ollama';
  return null;
}

export function hasProviderCredentials(provider: SupportedProvider): boolean {
  if (provider === 'google') return Boolean(process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim());
  if (provider === 'groq') return Boolean(process.env.GROQ_API_KEY?.trim());
  if (provider === 'ollama') return true;
  return false;
}

export function buildModelForProvider(
  provider: SupportedProvider,
  explicitModelId?: string,
): ResolvedModelConfig {
  const modelId = explicitModelId?.trim() || DEFAULT_MODELS[provider];

  if (provider === 'google') {
    const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
    if (!apiKey) {
      throw new Error('GOOGLE_GENERATIVE_AI_API_KEY is not configured.');
    }
    const google = createGoogleGenerativeAI({ apiKey });
    return { provider, modelId, model: google(modelId) };
  }

  if (provider === 'groq') {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) {
      throw new Error('GROQ_API_KEY is not configured.');
    }
    const groq = createGroq({ apiKey });
    return { provider, modelId, model: groq(modelId) };
  }

  const baseURL = (process.env.OLLAMA_BASE_URL || 'http://localhost:11434/v1').trim();
  const ollama = createOpenAICompatible({
    name: 'ollama',
    baseURL,
  });
  return { provider: 'ollama', modelId, model: ollama(modelId) };
}

/**
 * Resolves the primary configured LLM provider, gracefully falling back to
 * any other provider with valid credentials if the primary key is unset.
 */
export function getPrimaryModel(): ResolvedModelConfig {
  const requested = parseProvider(process.env.LLM_PROVIDER) || 'google';

  if (hasProviderCredentials(requested)) {
    return buildModelForProvider(requested, process.env.LLM_MODEL);
  }

  // If primary key is missing (e.g., Gemini key not yet added while Groq key exists),
  // fall back cleanly to the configured fallback provider when available.
  const fallback = parseProvider(process.env.LLM_FALLBACK_PROVIDER);
  if (fallback && hasProviderCredentials(fallback)) {
    return buildModelForProvider(fallback, process.env.LLM_FALLBACK_MODEL);
  }

  return buildModelForProvider(requested, process.env.LLM_MODEL);
}

/**
 * Returns a secondary model if a distinct fallback provider with credentials is configured.
 */
export function getFallbackModel(primaryProvider: SupportedProvider): ResolvedModelConfig | null {
  const raw = (process.env.LLM_FALLBACK_PROVIDER || '').trim().toLowerCase();
  if (!raw || raw === 'none') return null;

  const fallback = parseProvider(raw);
  if (!fallback || fallback === primaryProvider || !hasProviderCredentials(fallback)) {
    return null;
  }

  return buildModelForProvider(fallback, process.env.LLM_FALLBACK_MODEL);
}
