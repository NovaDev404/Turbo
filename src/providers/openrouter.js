import { modelForProvider } from './config.js';

const configuredTimeoutMs = Number.parseInt(process.env.PROVIDER_TIMEOUT_MS || '', 10);
const PROVIDER_TIMEOUT_MS = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
  ? configuredTimeoutMs
  : 60000;

function openaiMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map(message => {
    if (!message || typeof message !== 'object') return message;
    const { geminiSteps, geminiInteractionId, ...rest } = message;
    if (Array.isArray(rest.tool_calls)) {
      rest.tool_calls = rest.tool_calls.map(call => {
        if (!call || typeof call !== 'object') return call;
        const { signature, ...callRest } = call;
        const googleSignature = callRest.extra_content?.google?.thought_signature || signature;
        if (typeof googleSignature === 'string' && googleSignature) {
          callRest.extra_content = {
            ...(callRest.extra_content || {}),
            google: {
              ...(callRest.extra_content?.google || {}),
              thought_signature: googleSignature,
            },
          };
        }
        return callRest;
      });
    }
    return rest;
  });
}

function createOpenRouterClient(apiKey) {
  return {
    chat: {
      completions: {
        create: async body => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
          try {
            const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'X-Title': 'Turbo',
              },
              body: JSON.stringify({
                ...body,
                messages: openaiMessages(body.messages),
              }),
              signal: controller.signal,
            });

            const responseBody = await response.text();
            let parsed;
            try {
              parsed = responseBody ? JSON.parse(responseBody) : {};
            } catch {
              parsed = { message: responseBody };
            }

            if (!response.ok) {
              const error = new Error(parsed.error?.message || `OpenRouter request failed (${response.status})`);
              error.status = response.status;
              error.statusCode = response.status;
              error.error = parsed.error || parsed;
              throw error;
            }

            return parsed;
          } catch (error) {
            if (error?.name === 'AbortError') {
              const timeoutError = new Error(`OpenRouter request timed out after ${PROVIDER_TIMEOUT_MS}ms`);
              timeoutError.status = 408;
              timeoutError.statusCode = 408;
              throw error;
            }
            throw error;
          } finally {
            clearTimeout(timer);
          }
        },
      },
    },
  };
}

async function analyzeImageWithOpenRouter({ apiKey, model, prompt, mimeType, base64Data }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('OpenRouter vision requires an API key');
  }
  if (typeof base64Data !== 'string' || !base64Data.trim()) {
    throw new Error('OpenRouter vision requires image data');
  }
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error('OpenRouter vision requires a model ID');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'X-Title': 'Turbo',
      },
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: prompt || 'Describe this image in detail.' },
            {
              type: 'image_url',
              image_url: {
                url: `data:${mimeType || 'image/png'};base64,${base64Data}`,
              },
            },
          ],
        }],
      }),
      signal: controller.signal,
    });

    const responseText = await response.text();
    let body;
    try {
      body = responseText ? JSON.parse(responseText) : {};
    } catch {
      body = { message: responseText };
    }

    if (!response.ok) {
      const apiError = body.error;
      const message = typeof apiError === 'string'
        ? apiError
        : apiError?.message || body.message || `OpenRouter vision failed (${response.status})`;
      const error = new Error(message);
      error.status = response.status;
      error.statusCode = response.status;
      error.type = apiError?.type || null;
      error.code = apiError?.code || null;
      error.error = apiError || body;
      throw error;
    }

    const content = body.choices?.[0]?.message?.content;
    const description = typeof content === 'string'
      ? content.trim()
      : Array.isArray(content)
        ? content
          .map(part => typeof part?.text === 'string' ? part.text : '')
          .filter(Boolean)
          .join('\n')
          .trim()
        : '';

    if (!description) {
      const finishReason = body.choices?.[0]?.finish_reason;
      const error = new Error(
        finishReason
          ? `OpenRouter vision returned no text (finish reason: ${finishReason})`
          : 'OpenRouter vision returned an empty response',
      );
      error.status = 502;
      error.statusCode = 502;
      error.error = {
        finish_reason: finishReason || null,
        response: body,
      };
      throw error;
    }

    return description;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error(`OpenRouter vision request timed out after ${PROVIDER_TIMEOUT_MS}ms`);
      timeoutError.status = 408;
      timeoutError.statusCode = 408;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withOpenRouterKey(operation) {
  const { readConfig, keysForProvider } = await import('./config.js');
  const config = readConfig();
  const keys = keysForProvider(config, 'openrouter');
  let lastError = new Error('No OpenRouter keys available');
  for (const key of keys) {
    try {
      return await operation(key, modelForProvider('openrouter'));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export {
  createOpenRouterClient,
  analyzeImageWithOpenRouter,
  withOpenRouterKey,
};
