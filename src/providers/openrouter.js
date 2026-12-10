import { modelForProvider } from './config.js';

const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 60000);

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
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt || 'Describe this image in detail.' },
          { type: 'image_url', image_url: { url: `data:${mimeType};base64,${base64Data}` } },
        ],
      }],
    }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error?.message || `OpenRouter vision failed (${response.status})`);
  }

  return body.choices?.[0]?.message?.content || '';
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
