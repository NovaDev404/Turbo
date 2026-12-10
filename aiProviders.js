import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PREFERENCES_PATH = process.env.TURBO_PREFERENCES_PATH
  || path.join(__dirname, 'preferences.json');
const PROVIDER_ORDER = ['ally', 'gemini', 'openrouter'];
const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 60000);

function normalizeKeys(keys) {
  if (!Array.isArray(keys)) return [];
  return keys.filter(key => typeof key === 'string' && key.trim()).map(key => key.trim());
}

let configCache = null;
let configCacheMtime = null;
const CONFIG_CACHE_TTL_MS = 1000; // Re-check file modification time every second

function readConfig() {
  if (!fs.existsSync(PREFERENCES_PATH)) {
    throw new Error(`Missing preferences file: ${PREFERENCES_PATH}`);
  }

  const stats = fs.statSync(PREFERENCES_PATH);
  const currentMtime = stats.mtimeMs;

  // Return cached config if file hasn't been modified and cache is recent
  if (configCache && configCacheMtime === currentMtime) {
    return configCache;
  }

  const config = JSON.parse(fs.readFileSync(PREFERENCES_PATH, 'utf8'));
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('preferences.json must contain an object with gemini/openrouter keys');
  }

  const models = config.models && typeof config.models === 'object' ? config.models : {};

  configCache = {
    ally: normalizeKeys(config.ally),
    gemini: normalizeKeys(config.gemini),
    openrouter: normalizeKeys(config.openrouter),
    models: {
      ally: typeof models.ally === 'string' ? models.ally.trim() : '',
      gemini: typeof models.gemini === 'string' ? models.gemini.trim() : '',
      openrouter: typeof models.openrouter === 'string' ? models.openrouter.trim() : '',
    },
  };
  configCacheMtime = currentMtime;
  return configCache;
}

function keysForProvider(config, provider) {
  const keys = [...(config[provider] || [])];
  const envName = provider === 'gemini' ? 'GEMINI_API_KEY' : provider === 'openrouter' ? 'OPENROUTER_API_KEY' : 'ALLY_API_KEY';
  const envKey = typeof process.env[envName] === 'string' ? process.env[envName].trim() : '';
  if (envKey && !keys.includes(envKey)) keys.unshift(envKey);
  return keys;
}

function modelForProvider(provider) {
  const config = readConfig();
  if (provider === 'ally') {
    return config.models.ally || process.env.ALLY_MODEL || 'ally-ag';
  }
  if (provider === 'gemini') {
    return config.models.gemini || process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
  }
  return config.models.openrouter || process.env.OPENROUTER_MODEL || 'google/gemma-4-26b-a4b-it:free';
}

function moveKeyToBottom(keys, key) {
  const index = keys.indexOf(key);
  if (index === -1) return keys;
  return [...keys.slice(0, index), ...keys.slice(index + 1), key];
}

function saveConfig(config) {
  const existing = JSON.parse(fs.readFileSync(PREFERENCES_PATH, 'utf8'));
  existing.ally = config.ally;
  existing.gemini = config.gemini;
  existing.openrouter = config.openrouter;
  
  // Atomic write: write to temp file then rename
  const tempPath = `${PREFERENCES_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, PREFERENCES_PATH);
  
  // Invalidate cache after save
  configCache = null;
  configCacheMtime = null;
}

function getErrorDetails(error) {
  return {
    status: error.status || error.statusCode || error.code || null,
    message: error.message || null,
    type: error.type || error.error?.type || null,
    code: error.code || error.error?.code || null,
    body: error.error || error.body || error.response?.data || null,
  };
}

function redactSensitiveFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  
  const sensitiveKeys = new Set([
    'key', 'apikey', 'api_key', 'token', 'password', 'secret',
    'auth', 'authorization', 'credential', 'bearer', 'session',
    'cookie', 'csrf', 'xsrf', 'private', 'access_token', 'refresh_token',
  ]);
  
  if (Array.isArray(obj)) {
    return obj.map(item => redactSensitiveFields(item));
  }
  
  const redacted = {};
  for (const [key, value] of Object.entries(obj)) {
    const lowerKey = key.toLowerCase();
    if (sensitiveKeys.has(lowerKey) || lowerKey.includes('secret') || lowerKey.includes('token') || lowerKey.includes('key')) {
      redacted[key] = '[REDACTED]';
    } else if (typeof value === 'object' && value !== null) {
      redacted[key] = redactSensitiveFields(value);
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

export { redactSensitiveFields };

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
  if (!step || typeof step !== 'object') return null;
  if (!['thought', 'function_call', 'model_output'].includes(step.type)) return null;
  const cloned = { type: step.type };
  if (typeof step.id === 'string' && step.id) cloned.id = step.id;
  if (typeof step.signature === 'string' && step.signature) cloned.signature = step.signature;
  if (typeof step.name === 'string' && step.name) cloned.name = step.name;
  if (step.arguments && typeof step.arguments === 'object') cloned.arguments = step.arguments;
  if (step.content !== undefined) {
    cloned.content = Array.isArray(step.content)
      ? step.content
      : geminiTextContent(messageText(step.content));
  }
  return cloned;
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

      const text = messageText(message.content).trim();
      if (text) input.push({ type: 'model_output', content: geminiTextContent(text) });

      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        if (!call?.function?.name) continue;
        const id = call.id || `call-${call.function.name}-${input.length}`;
        callNames.set(id, call.function.name);
        let args = {};
        try {
          args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
        } catch {
          args = {};
        }
        input.push({
          type: 'function_call',
          id,
          name: call.function.name,
          arguments: args,
        });
      }
      continue;
    }

    if (message.role === 'tool') {
      const name = callNames.get(message.tool_call_id) || message.name;
      if (!name) continue;
      input.push({
        type: 'function_result',
        name,
        call_id: message.tool_call_id,
        result: geminiTextContent(messageText(message.content) || '{}'),
      });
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
  return (Array.isArray(interaction?.steps) ? interaction.steps : []).filter(step =>
    step && ['thought', 'function_call', 'model_output'].includes(step.type)
  );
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
      if (!step.id) step.id = `gemini-${step.name}-${toolCalls.length}`;
      toolCalls.push({
        id: step.id,
        type: 'function',
        signature: step.signature,
        function: {
          name: step.name,
          arguments: JSON.stringify(step.arguments || {}),
        },
      });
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

function openaiMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map(message => {
    if (!message || typeof message !== 'object') return message;
    const { geminiSteps, geminiInteractionId, ...rest } = message;
    if (Array.isArray(rest.tool_calls)) {
      rest.tool_calls = rest.tool_calls.map(call => {
        if (!call || typeof call !== 'object') return call;
        const { signature, ...callRest } = call;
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
            const response = await fetch('https://ally.nabzclan.vip/api/collective/v1/chat/completions', {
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

async function withAIKey(operation) {
  let lastError = new Error('No usable Ally, Gemini, or OpenRouter keys in preferences.json');

  for (const provider of PROVIDER_ORDER) {
    const currentConfig = readConfig();
    const currentKeys = keysForProvider(currentConfig, provider);

    for (let index = 0; index < currentKeys.length; index++) {
      const key = currentKeys[index];
      const client = createProviderClient(provider, key);

      let retryCount = 0;
      const maxRetries = 2;
      
      while (retryCount <= maxRetries) {
        try {
          console.log(`[Turbo] Using ${providerLabel(provider)} key ${index + 1} of ${currentKeys.length}.`);
          return await operation(client, provider, key);
        } catch (error) {
          lastError = error;
          const errorDetails = redactSensitiveFields(getErrorDetails(error));
          
          // Retry on 429 rate limit errors
          if (error.status === 429 && retryCount < maxRetries) {
            const waitMs = retryDelayMs(errorDetails, error);
            console.log(`[Turbo] ${providerLabel(provider)} rate limited. Retrying in ${Math.ceil(waitMs / 1000)}s.`);
            await sleep(waitMs);
            retryCount++;
            continue;
          }
          
          console.error(`[Turbo] ${providerLabel(provider)} request failed. ${JSON.stringify(errorDetails)}`);

          const latestConfig = readConfig();
          const providerKeys = latestConfig[provider];
          if (Array.isArray(providerKeys) && providerKeys.includes(key)) {
            latestConfig[provider] = moveKeyToBottom(providerKeys, key);
            saveConfig(latestConfig);
          }
          break;
        }
      }
    }
  }

  throw lastError;
}

async function createChatCompletion({
  messages,
  tools,
  temperature = 0.7,
  max_tokens = 1200,
  tool_choice = 'auto',
}) {
  return withAIKey(async (client, provider) => {
    const request = {
      model: modelForProvider(provider),
      messages,
      temperature,
      max_tokens: provider === 'ally' ? 110000 : max_tokens,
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
  });
}

async function analyzeImageWithGemini({ apiKey, model, prompt, mimeType, base64Data }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(`${url}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{
        role: 'user',
        parts: [
          { text: prompt || 'Describe this image in detail.' },
          { inline_data: { mime_type: mimeType, data: base64Data } },
        ],
      }],
    }),
  });

  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(body.error?.message || `Gemini vision failed (${response.status})`);
  }

  const parts = body.candidates?.[0]?.content?.parts || [];
  return parts.map(part => part.text || '').filter(Boolean).join('\n') || '';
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

async function withGeminiKey(operation) {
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

async function withOpenRouterKey(operation) {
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
  createChatCompletion,
  readConfig,
  PREFERENCES_PATH,
  analyzeImageWithGemini,
  analyzeImageWithOpenRouter,
  withGeminiKey,
  withOpenRouterKey,
  modelForProvider,
  normalizeKeys,
  keysForProvider,
  moveKeyToBottom,
  saveConfig,
  getErrorDetails,
  retryDelayMs,
};
