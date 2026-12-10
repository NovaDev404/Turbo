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

function createAllyClient(apiKey) {
  return {
    chat: {
      completions: {
        create: async body => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
          try {
            const response = await fetch('https://ally.nabzclan.vip/v1/chat/completions', {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                ...body,
                model: body.model || modelForProvider('ally'),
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
              const error = new Error(parsed.error?.message || `Ally request failed (${response.status})`);
              error.status = response.status;
              error.statusCode = response.status;
              error.error = parsed.error || parsed;
              throw error;
            }

            return parsed;
          } catch (error) {
            if (error?.name === 'AbortError') {
              const timeoutError = new Error(`Ally request timed out after ${PROVIDER_TIMEOUT_MS}ms`);
              timeoutError.status = 408;
              timeoutError.statusCode = 408;
              throw timeoutError;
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

async function analyzeImageWithAlly({ apiKey, model, prompt, mimeType, base64Data }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Ally vision requires an API key');
  }
  if (typeof base64Data !== 'string' || !base64Data.trim()) {
    throw new Error('Ally vision requires image data');
  }

  const selectedModel = model || modelForProvider('ally');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  try {
    const response = await fetch('https://ally.nabzclan.vip/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: selectedModel,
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

    const responseBody = await response.text();
    let parsed;
    try {
      parsed = responseBody ? JSON.parse(responseBody) : {};
    } catch {
      parsed = { message: responseBody };
    }

    if (!response.ok) {
      const error = new Error(
        parsed.error?.message || parsed.message || `Ally vision request failed (${response.status})`,
      );
      error.status = response.status;
      error.statusCode = response.status;
      error.error = parsed.error || parsed;
      throw error;
    }

    const content = parsed.choices?.[0]?.message?.content;
    const description = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map(part => typeof part?.text === 'string' ? part.text : '').filter(Boolean).join('\n')
        : '';

    if (!description.trim()) {
      throw new Error(`Ally vision returned an empty response for model "${selectedModel}"`);
    }

    return description;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error(`Ally vision request timed out after ${PROVIDER_TIMEOUT_MS}ms`);
      timeoutError.status = 408;
      timeoutError.statusCode = 408;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withAllyKey(operation) {
  const { readConfig, keysForProvider } = await import('./config.js');
  const config = readConfig();
  const keys = keysForProvider(config, 'ally');
  let lastError = new Error('No Ally keys available');
  for (const key of keys) {
    try {
      return await operation(key, modelForProvider('ally'));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export {
  createAllyClient,
  analyzeImageWithAlly,
  withAllyKey,
};
