import { readConfig, keysForProvider, modelForProvider, moveKeyToBottom, saveConfig, getErrorDetails, redactSensitiveFields, normalizeKeys } from './config.js';
import { createAllyClient, analyzeImageWithAlly, withAllyKey } from './ally.js';
import { createGeminiClient, withGeminiKey, retryDelayMs, analyzeImageWithGemini } from './gemini.js';
import { createOpenRouterClient, withOpenRouterKey, analyzeImageWithOpenRouter } from './openrouter.js';

const PROVIDER_ORDER = ['ally', 'gemini', 'openrouter'];
const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 60000);

function createProviderClient(provider, key) {
  if (provider === 'ally') return createAllyClient(key);
  if (provider === 'gemini') return createGeminiClient(key);
  return createOpenRouterClient(key);
}

function providerLabel(provider) {
  if (provider === 'ally') return 'Ally';
  if (provider === 'gemini') return 'Gemini';
  return 'OpenRouter';
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function withAIKey(operation, preferredProvider = null) {
  let lastError = new Error('No usable Ally, Gemini, or OpenRouter keys in preferences.json');
  const providers = preferredProvider ? [preferredProvider] : PROVIDER_ORDER;

  if (providers.some(provider => !PROVIDER_ORDER.includes(provider))) {
    throw new Error(`Unsupported AI provider: ${preferredProvider}`);
  }

  for (const provider of providers) {
    const currentConfig = readConfig();
    const currentKeys = keysForProvider(currentConfig, provider);

    for (let index = 0; index < currentKeys.length; index++) {
      const key = currentKeys[index];
      try {
        return await operation(provider, key, modelForProvider(provider));
      } catch (error) {
        lastError = error;
        const errorDetails = getErrorDetails(error);
        console.error(`[Turbo] ${providerLabel(provider)} key ${index + 1}/${currentKeys.length} failed:`, errorDetails);

        // Rotate a failed key, but keep a running tool conversation on its
        // original provider so provider-specific tool state is not discarded.
        const latestConfig = readConfig();
        const providerKeys = latestConfig[provider];
        if (Array.isArray(providerKeys) && providerKeys.includes(key)) {
          latestConfig[provider] = moveKeyToBottom(providerKeys, key);
          saveConfig(latestConfig);
        }
      }
    }
  }

  throw lastError;
}

async function createChatCompletion({ messages, tools = [], tool_choice = 'auto', provider: preferredProvider = null }) {
  return withAIKey(async (provider, key, model) => {
    const client = createProviderClient(provider, key);
    const request = {
      model,
      messages,
      temperature: 0.7,
      max_tokens: provider === 'ally' ? 110000 : 2048,
    };

    if (Array.isArray(tools) && tools.length) {
      request.tools = tools;
      request.tool_choice = tool_choice;
      if (provider === 'openrouter') {
        request.parallel_tool_calls = true;
      }
    }

    const response = await client.chat.completions.create(request);
    const message = response.choices?.[0]?.message || { role: 'assistant', content: '' };

    return {
      provider,
      model: modelForProvider(provider),
      content: message.content || '',
      message,
      response,
    };
  }, preferredProvider);
}

async function withGeminiKeyRetry(operation) {
  let lastError = new Error('No Gemini keys available');
  const config = readConfig();
  const keys = keysForProvider(config, 'gemini');

  for (const key of keys) {
    try {
      return await operation(key, modelForProvider('gemini'));
    } catch (error) {
      lastError = error;
      const errorDetails = getErrorDetails(error);
      const response = { status: errorDetails.status };
      const waitMs = retryDelayMs(errorDetails, response);
      console.log(`[Turbo] Gemini request failed. Retrying in ${Math.ceil(waitMs / 1000)}s.`);
      await sleep(waitMs);
    }
  }
  throw lastError;
}

async function withVisionKey({ prompt, mimeType, base64Data }) {
  let lastError = new Error('No Ally, Gemini, or OpenRouter keys available');
  const config = readConfig();

  // Ally uses the OpenAI-compatible multimodal Chat Completions format.
  // Keep Gemini and OpenRouter as fallbacks for keys/models without vision access.
  const allyKeys = keysForProvider(config, 'ally');
  for (const key of allyKeys) {
    try {
      const result = await analyzeImageWithAlly({
        apiKey: key,
        model: modelForProvider('ally'),
        prompt,
        mimeType,
        base64Data,
      });
      return { description: result, provider: 'ally' };
    } catch (error) {
      lastError = error;
      console.error('[Turbo] Ally vision key failed:', getErrorDetails(error));
    }
  }

  const geminiKeys = keysForProvider(config, 'gemini');
  for (const key of geminiKeys) {
    try {
      const result = await analyzeImageWithGemini({
        apiKey: key,
        model: modelForProvider('gemini'),
        prompt,
        mimeType,
        base64Data,
      });
      return { description: result, provider: 'gemini' };
    } catch (error) {
      lastError = error;
      console.error('[Turbo] Gemini vision key failed:', getErrorDetails(error));
    }
  }

  const openrouterKeys = keysForProvider(config, 'openrouter');
  for (const key of openrouterKeys) {
    try {
      const result = await analyzeImageWithOpenRouter({
        apiKey: key,
        model: modelForProvider('openrouter'),
        prompt,
        mimeType,
        base64Data,
      });
      return { description: result, provider: 'openrouter' };
    } catch (error) {
      lastError = error;
      console.error('[Turbo] OpenRouter vision key failed:', getErrorDetails(error));
    }
  }

  throw lastError;
}

export {
  PROVIDER_ORDER,
  PROVIDER_TIMEOUT_MS,
  createProviderClient,
  providerLabel,
  withAIKey,
  createChatCompletion,
  withAllyKey,
  withGeminiKey,
  withOpenRouterKey,
  withGeminiKeyRetry,
  withVisionKey,
  readConfig,
  keysForProvider,
  modelForProvider,
  moveKeyToBottom,
  saveConfig,
  getErrorDetails,
  redactSensitiveFields,
  normalizeKeys,
  retryDelayMs,
  analyzeImageWithAlly,
  analyzeImageWithGemini,
  analyzeImageWithOpenRouter,
};
