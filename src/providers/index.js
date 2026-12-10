import { readConfig, keysForProvider, modelForProvider, moveKeyToBottom, saveConfig, getErrorDetails, redactSensitiveFields, normalizeKeys } from './config.js';
import { createAllyClient, analyzeImageWithAlly, withAllyKey } from './ally.js';
import { createGeminiClient, withGeminiKey, retryDelayMs, analyzeImageWithGemini } from './gemini.js';
import { createOpenRouterClient, withOpenRouterKey, analyzeImageWithOpenRouter } from './openrouter.js';

const PROVIDER_ORDER = ['ally', 'gemini', 'openrouter'];
// Ally's public Chat Completions docs do not explicitly guarantee image input.
// Prefer providers with documented base64 vision support; retain Ally last as a fallback.
const VISION_PROVIDER_ORDER = ['openrouter', 'gemini', 'ally'];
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

function normalizeVisionDescription(result, provider = 'vision') {
  const description = typeof result === 'string'
    ? result.trim()
    : String(result?.description || '').trim();

  if (!description) {
    const error = new Error(provider + ' vision returned an empty description');
    error.status = 502;
    error.code = 'VISION_EMPTY_RESPONSE';
    throw error;
  }

  const missingImagePatterns = [
    /\b(?:i|we)\s+(?:do not|don't|cannot|can't|can not)\s+(?:seem to\s+)?see\s+(?:an?\s+)?image\b/i,
    /\bno image\s+(?:was\s+)?(?:attached|provided|received|included|available)\b/i,
    /\bimage\s+(?:did not|didn't|has not|hasn't)\s+(?:come through|arrived|been attached|been provided)\b/i,
    /\b(?:there is|there's)\s+no image\s+(?:attached|provided|included)\b/i,
    /\b(?:i|we)\s+(?:have not|haven't)\s+received\s+(?:an?\s+)?image\b/i,
  ];

  if (missingImagePatterns.some(pattern => pattern.test(description))) {
    const error = new Error(
      provider + ' returned a no-image acknowledgement even though Turbo supplied image bytes; trying the next vision provider.',
    );
    error.status = 502;
    error.statusCode = 502;
    error.code = 'VISION_INPUT_NOT_RECEIVED';
    throw error;
  }

  return description;
}

async function runVisionFallback({ prompt, mimeType, base64Data, providers = [] }) {
  let lastError = new Error('No Ally, Gemini, or OpenRouter vision keys are available');
  let attempted = false;

  for (const providerConfig of providers) {
    const { provider, keys = [], model, analyze } = providerConfig;
    if (typeof analyze !== 'function' || !Array.isArray(keys)) continue;

    for (let index = 0; index < keys.length; index += 1) {
      attempted = true;
      try {
        const result = await analyze({
          apiKey: keys[index],
          model,
          prompt,
          mimeType,
          base64Data,
        });
        return {
          description: normalizeVisionDescription(result, provider),
          provider,
        };
      } catch (error) {
        lastError = error;
        console.error(
          '[Turbo] ' + provider + ' vision key ' + (index + 1) + '/' + keys.length + ' failed:',
          getErrorDetails(error),
        );
      }
    }
  }

  if (!attempted) {
    throw new Error('No Ally, Gemini, or OpenRouter API keys are configured for image analysis');
  }
  throw lastError;
}

async function withVisionKey({ prompt, mimeType, base64Data }) {
  const config = readConfig();
  const providerFunctions = {
    openrouter: analyzeImageWithOpenRouter,
    gemini: analyzeImageWithGemini,
    ally: analyzeImageWithAlly,
  };

  const providers = VISION_PROVIDER_ORDER.map(provider => ({
    provider,
    keys: keysForProvider(config, provider),
    model: modelForProvider(provider),
    analyze: providerFunctions[provider],
  }));

  return runVisionFallback({ prompt, mimeType, base64Data, providers });
}

export {
  PROVIDER_ORDER,
  PROVIDER_TIMEOUT_MS,
  VISION_PROVIDER_ORDER,
  createProviderClient,
  providerLabel,
  withAIKey,
  createChatCompletion,
  withAllyKey,
  withGeminiKey,
  withOpenRouterKey,
  withGeminiKeyRetry,
  withVisionKey,
  runVisionFallback,
  normalizeVisionDescription,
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
