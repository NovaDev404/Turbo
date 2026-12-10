import { modelForProvider } from './config.js';

const configuredTimeoutMs = Number.parseInt(process.env.PROVIDER_TIMEOUT_MS || '', 10);
const PROVIDER_TIMEOUT_MS = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
  ? configuredTimeoutMs
  : 60000;

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(part => (typeof part?.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return content == null ? '' : String(content);
}

function geminiTextContent(text) {
  return [{ type: 'text', text }];
}

function sanitizeGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const clean = {};
  if (typeof schema.type === 'string') clean.type = schema.type;
  if (typeof schema.description === 'string') clean.description = schema.description;
  if (Array.isArray(schema.enum)) clean.enum = schema.enum;
  if (Array.isArray(schema.required)) clean.required = schema.required.filter(name => typeof name === 'string');
  if (schema.properties && typeof schema.properties === 'object') {
    clean.properties = {};
    for (const [name, value] of Object.entries(schema.properties)) {
      clean.properties[name] = sanitizeGeminiSchema(value);
    }
  }
  if (schema.items) clean.items = sanitizeGeminiSchema(schema.items);
  if (!clean.type) clean.type = schema.properties ? 'object' : 'string';
  return clean;
}

function toGeminiTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map(tool => {
    const fn = tool?.function && typeof tool.function === 'object' ? tool.function : tool;
    return {
      type: 'function',
      name: fn.name,
      description: fn.description || '',
      parameters: sanitizeGeminiSchema(fn.parameters || { type: 'object', properties: {} }),
    };
  }).filter(tool => tool.name);
}

function cloneGeminiStep(step) {
  if (!step || typeof step !== 'object' || typeof step.type !== 'string') return null;

  // Stateless Interactions API requests must replay every original step.
  // Keep unknown/future step types too: tool retrieval steps can also carry
  // signatures required to validate later tool calls and results.
  try {
    return JSON.parse(JSON.stringify(step));
  } catch {
    return null;
  }
}

function parseFunctionArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function getThoughtSignature(value) {
  if (!value || typeof value !== 'object') return null;

  const direct = value.signature
    || value.thought_signature
    || value.thoughtSignature
    || value.extra_content?.google?.thought_signature;

  if (typeof direct === 'string' && direct) return direct;

  if (Array.isArray(value.content)) {
    for (const part of value.content) {
      const signature = part?.thought_signature || part?.thoughtSignature;
      if (typeof signature === 'string' && signature) return signature;
    }
  }

  return null;
}

function toGeminiInput(messages) {
  const input = [];
  const systemParts = [];
  const callNames = new Map();

  for (const message of (Array.isArray(messages) ? messages : []).filter(Boolean)) {
    if (message.role === 'system') {
      const text = messageText(message.content).trim();
      if (text) systemParts.push(text);
      continue;
    }

    if (message.role === 'user') {
      const text = messageText(message.content).trim();
      if (text) input.push({ type: 'user_input', content: geminiTextContent(text) });
      continue;
    }

    if (message.role === 'assistant') {
      if (Array.isArray(message.geminiSteps) && message.geminiSteps.length) {
        for (const step of message.geminiSteps) {
          const cloned = cloneGeminiStep(step);
          if (!cloned) continue;
          input.push(cloned);
          if (cloned.type === 'function_call' && cloned.id && cloned.name) {
            callNames.set(cloned.id, cloned.name);
          }
        }
        continue;
      }

      // Handle OpenAI-style tool_calls format, including Google's
      // Chat Completions thought-signature extension.
      if (Array.isArray(message.tool_calls) && message.tool_calls.length) {
        for (let index = 0; index < message.tool_calls.length; index += 1) {
          const toolCall = message.tool_calls[index];
          const fn = toolCall?.function || {};
          const callId = toolCall?.id || `call_${fn.name || 'tool'}_${index}`;
          const functionCall = {
            type: 'function_call',
            id: callId,
            name: fn.name,
            arguments: parseFunctionArguments(fn.arguments),
          };
          const signature = getThoughtSignature(toolCall);
          if (signature) functionCall.signature = signature;
          input.push(functionCall);
          if (fn.name) callNames.set(callId, fn.name);
        }
        continue;
      }

      const text = messageText(message.content).trim();
      if (text) input.push({ type: 'model_output', content: geminiTextContent(text) });
      continue;
    }

    if (message.role === 'tool') {
      const toolName = callNames.get(message.tool_call_id);
      if (toolName) {
        const serializedResult = messageText(message.content);
        let result = serializedResult;
        try {
          result = JSON.parse(serializedResult);
        } catch {
          // Plain-text tool responses are valid results too.
        }
        input.push({
          type: 'function_result',
          name: toolName,
          call_id: message.tool_call_id,
          result,
        });
      }
      continue;
    }
  }

  return {
    input,
    systemInstruction: systemParts.join('\n\n'),
  };
}

function retryDelayMs(errorBody, response) {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(15000, retryAfter * 1000);
  const message = String(errorBody?.message || '');
  const seconds = Number((message.match(/retry in (\d+(?:\.\d+)?)s/i) || [])[1]);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(15000, Math.ceil(seconds * 1000) + 250);
  return 4000;
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

function geminiStepsFromInteraction(interaction) {
  let callIndex = 0;
  return (Array.isArray(interaction?.steps) ? interaction.steps : [])
    .filter(step => step && typeof step === 'object' && typeof step.type === 'string')
    .map(step => {
      if (step.type !== 'function_call') return step;
      const id = step.id || `call_${step.name || 'tool'}_${callIndex}`;
      callIndex += 1;
      return step.id ? step : { ...step, id };
    });
}

function interactionToChatCompletion(interaction) {
  const modelSteps = geminiStepsFromInteraction(interaction);
  const texts = [];
  const toolCalls = [];

  for (const step of modelSteps) {
    if (step.type === 'model_output') {
      const text = messageText(step.content).trim();
      if (text) texts.push(text);
    }
    if (step.type === 'function_call' && step.name) {
      const call = {
        id: step.id || `call_${step.name}_${toolCalls.length}`,
        type: 'function',
        function: {
          name: step.name,
          arguments: JSON.stringify(step.arguments || {}),
        },
      };
      const signature = getThoughtSignature(step);
      if (signature) {
        call.extra_content = {
          google: {
            thought_signature: signature,
          },
        };
      }
      toolCalls.push(call);
    }
  }

  return {
    id: interaction.id,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: texts.join('\n') || null,
        tool_calls: toolCalls.length ? toolCalls : undefined,
        geminiSteps: modelSteps,
        geminiInteractionId: interaction.id,
      },
      finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
    }],
    usage: {
      prompt_tokens: interaction.usage?.total_input_tokens,
      completion_tokens: interaction.usage?.total_output_tokens,
      total_tokens: interaction.usage?.total_tokens,
    },
  };
}

function createGeminiClient(apiKey) {
  return {
    chat: {
      completions: {
        create: async body => {
          const { input, systemInstruction } = toGeminiInput(body.messages);
          if (!input.length) throw new Error('Gemini request has no input messages');

          const payload = {
            model: body.model || process.env.GEMINI_MODEL || 'gemini-flash-lite-latest',
            store: false,
            stream: false,
            input,
            tools: toGeminiTools(body.tools),
          };
          if (systemInstruction) payload.system_instruction = systemInstruction;
          if (body.max_tokens) {
            payload.generation_config = { max_output_tokens: body.max_tokens };
          }

          let parsed = {};
          let response;
          for (let attempt = 1; attempt <= 3; attempt++) {
            response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey,
              },
              body: JSON.stringify(payload),
            });

            const responseBody = await response.text();
            try {
              parsed = responseBody ? JSON.parse(responseBody) : {};
            } catch {
              parsed = { message: responseBody };
            }

            if (response.ok) break;
            if (response.status === 429 && attempt < 3) {
              const waitMs = retryDelayMs(parsed.error || parsed, response);
              console.log(`[Turbo] Gemini rate limited. Retrying in ${Math.ceil(waitMs / 1000)}s.`);
              await sleep(waitMs);
              continue;
            }

            const error = new Error(parsed.error?.message || parsed.message || `Gemini request failed (${response.status})`);
            error.status = response.status;
            error.statusCode = response.status;
            error.error = parsed.error || parsed;
            throw error;
          }

          if (parsed.status && parsed.status !== 'completed' && parsed.status !== 'requires_action') {
            const error = new Error(parsed.error?.message || `Gemini interaction ${parsed.status}`);
            error.status = 502;
            error.error = parsed;
            throw error;
          }

          return interactionToChatCompletion(parsed);
        },
      },
    },
  };
}

async function analyzeImageWithGemini({ apiKey, model, prompt, mimeType, base64Data }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Gemini vision requires an API key');
  }
  if (typeof base64Data !== 'string' || !base64Data.trim()) {
    throw new Error('Gemini vision requires image data');
  }

  const selectedModel = model || modelForProvider('gemini');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(selectedModel)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [
            { text: prompt || 'Describe this image in detail.' },
            { inline_data: { mime_type: mimeType || 'image/png', data: base64Data } },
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
        : apiError?.message || body.message || `Gemini vision failed (${response.status})`;
      const error = new Error(message);
      error.status = response.status;
      error.statusCode = response.status;
      error.type = apiError?.status || apiError?.type || null;
      error.code = apiError?.code || null;
      error.error = apiError || body;
      throw error;
    }

    const candidate = body.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const description = parts
      .map(part => typeof part?.text === 'string' ? part.text : '')
      .filter(Boolean)
      .join('\n')
      .trim();

    if (!description) {
      const reason = candidate?.finishReason || body.promptFeedback?.blockReason;
      const error = new Error(
        reason
          ? `Gemini vision returned no text (finish reason: ${reason})`
          : 'Gemini vision returned an empty response',
      );
      error.status = 502;
      error.statusCode = 502;
      error.error = {
        finishReason: candidate?.finishReason || null,
        promptFeedback: body.promptFeedback || null,
        response: body,
      };
      throw error;
    }

    return description;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const timeoutError = new Error(`Gemini vision request timed out after ${PROVIDER_TIMEOUT_MS}ms`);
      timeoutError.status = 408;
      timeoutError.statusCode = 408;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function withGeminiKey(operation) {
  const { readConfig, keysForProvider } = await import('./config.js');
  const config = readConfig();
  const keys = keysForProvider(config, 'gemini');
  let lastError = new Error('No Gemini keys available');
  for (const key of keys) {
    try {
      return await operation(key, modelForProvider('gemini'));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export {
  createGeminiClient,
  analyzeImageWithGemini,
  withGeminiKey,
  retryDelayMs,
  toGeminiInput,
  interactionToChatCompletion,
};
