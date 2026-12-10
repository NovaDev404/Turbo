import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { readConfig, normalizeKeys, keysForProvider, modelForProvider, moveKeyToBottom, saveConfig, getErrorDetails, retryDelayMs } from './aiProviders.js';
import { buildWebSystemPrompt } from './systemPrompt.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER_ORDER = ['gemini', 'openrouter'];

const app = express();
const PORT = process.env.API_PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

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

function toGeminiInput(messages) {
  const input = [];
  const systemParts = [];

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
      const text = messageText(message.content).trim();
      if (text) input.push({ type: 'model_output', content: geminiTextContent(text) });
      continue;
    }
  }

  return {
    input,
    systemInstruction: systemParts.join('\n\n'),
  };
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms));
}

async function streamGemini(messages, apiKey, model) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?key=${apiKey}`;

  // Convert messages to Gemini format
  const contents = [];
  let systemInstruction = '';

  for (const msg of messages) {
    if (msg.role === 'system') {
      systemInstruction = msg.content;
    } else if (msg.role === 'user') {
      contents.push({
        role: 'user',
        parts: [{ text: msg.content }]
      });
    } else if (msg.role === 'assistant') {
      contents.push({
        role: 'model',
        parts: [{ text: msg.content }]
      });
    }
  }

  const data = {
    contents,
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 2048,
    }
  };

  if (systemInstruction) {
    data.systemInstruction = {
      parts: [{ text: systemInstruction }]
    };
  }

  let response;
  for (let attempt = 1; attempt <= 3; attempt++) {
    response = await fetch(`${url}&alt=sse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });

    if (response.ok) break;
    if (response.status === 429 && attempt < 3) {
      const errorBody = await response.json().catch(() => ({}));
      const waitMs = retryDelayMs(errorBody.error || errorBody, response);
      console.log(`[Turbo API] Gemini rate limited. Retrying in ${Math.ceil(waitMs / 1000)}s.`);
      await sleep(waitMs);
      continue;
    }

    const errorText = await response.text();
    throw new Error(`Gemini API error: ${response.status} - ${errorText}`);
  }

  return response.body;
}

async function streamOpenRouter(messages, apiKey, model) {
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Title': 'Turbo',
    },
    body: JSON.stringify({
      model,
      messages,
      stream: true,
      temperature: 0.7,
      max_tokens: 2048,
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`OpenRouter API error: ${response.status} - ${errorText}`);
  }

  return response.body;
}

async function streamWithProviders(messages) {
  let lastError = new Error('No usable Gemini or OpenRouter keys in preferences.json');

  for (const provider of PROVIDER_ORDER) {
    const config = readConfig();
    const keys = keysForProvider(config, provider);

    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      const model = modelForProvider(provider);

      try {
        console.log(`[Turbo API] Using ${provider} key ${index + 1} of ${keys.length}.`);
        const stream = provider === 'gemini'
          ? await streamGemini(messages, key, model)
          : await streamOpenRouter(messages, key, model);
        return { stream, provider };
      } catch (error) {
        lastError = error;
        console.error(`[Turbo API] ${provider} request failed. ${JSON.stringify(getErrorDetails(error))}`);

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

// Chat endpoint
app.post('/chat', async (req, res) => {
  const { message, history = [] } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'No message provided' });
  }

  // Set headers for streaming
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  try {
    // Build messages array
    const messages = [
      { role: 'system', content: buildWebSystemPrompt() },
      ...history.map(msg => ({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: msg.content
      })),
      { role: 'user', content: message }
    ];

    // Call with provider fallback
    const { stream, provider } = await streamWithProviders(messages);

    // Stream the response
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const data = line.slice(6);
          try {
            const parsed = JSON.parse(data);
            let content = null;

            if (provider === 'gemini') {
              content = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
            } else {
              content = parsed.choices?.[0]?.delta?.content;
            }

            if (content) {
              res.write(`data: ${JSON.stringify({ content })}\n\n`);
            }
          } catch (e) {
            // Skip invalid JSON
          }
        }
      }
    }

    res.write('data: [DONE]\n\n');
    res.end();
  } catch (error) {
    console.error('Chat error:', error);
    res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
    res.end();
  }
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'turbo-api' });
});

// Start server
app.listen(PORT, () => {
  console.log(`Turbo API server running on port ${PORT}`);
});
