import 'dotenv/config';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { readConfig, normalizeKeys, keysForProvider, modelForProvider, moveKeyToBottom, saveConfig, getErrorDetails, retryDelayMs, createProviderClient, redactSensitiveFields } from '../providers/index.js';
import { buildWebSystemPrompt } from '../prompts/system.js';


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROVIDER_ORDER = ['ally', 'gemini', 'openrouter'];

const app = express();
const PORT = process.env.API_PORT || 3001;


const TURBO_API_TOKEN = String(process.env.TURBO_API_TOKEN || '').trim();
const API_TOKEN_BUFFER = Buffer.from(TURBO_API_TOKEN);
if (API_TOKEN_BUFFER.length < 32) {
  throw new Error('TURBO_API_TOKEN must be configured with at least 32 characters before starting the Turbo API.');
}

const API_CORS_ORIGINS = String(process.env.API_CORS_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean)
  .map(origin => {
    try {
      return new URL(origin).origin;
    } catch {
      return '';
    }
  })
  .filter(Boolean);

const API_RATE_LIMIT_MAX = Math.max(1, Math.min(Number(process.env.API_RATE_LIMIT_MAX) || 20, 1000));
const API_RATE_LIMIT_WINDOW_MS = Math.max(1000, Number(process.env.API_RATE_LIMIT_WINDOW_MS) || 60000);
const apiRateLimitBuckets = new Map();
const MAX_RATE_LIMIT_BUCKETS = 10000;

function requireApiToken(req, res, next) {
  const match = String(req.get('authorization') || '').match(/^Bearer\s+(.+)$/i);
  const supplied = Buffer.from(match?.[1] || '');

  if (!match || supplied.length !== API_TOKEN_BUFFER.length ||
      !timingSafeEqual(supplied, API_TOKEN_BUFFER)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  return next();
}

function rateLimitChat(req, res, next) {
  const now = Date.now();
  const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
  let bucket = apiRateLimitBuckets.get(clientIp);

  if (!bucket || bucket.resetAt <= now) {
    if (!bucket && apiRateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
      for (const [key, value] of apiRateLimitBuckets) {
        if (value.resetAt <= now) apiRateLimitBuckets.delete(key);
      }
      if (apiRateLimitBuckets.size >= MAX_RATE_LIMIT_BUCKETS) {
        return res.status(503).json({ error: 'Rate limiter is temporarily full. Try again shortly.' });
      }
    }

    bucket = { count: 0, resetAt: now + API_RATE_LIMIT_WINDOW_MS };
    apiRateLimitBuckets.set(clientIp, bucket);
  }

  if (bucket.count >= API_RATE_LIMIT_MAX) {
    const retryAfterSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return res.status(429).json({ error: 'Too many requests. Please try again later.' });
  }

  bucket.count += 1;
  return next();
}

// Restrict browser access to explicitly configured origins.
// Non-browser clients still need the bearer token on /chat.
app.use(cors({
  origin(origin, callback) {
    callback(null, Boolean(origin && API_CORS_ORIGINS.includes(origin)));
  },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 86400,
}));

// Protect /chat before parsing potentially large request bodies.
app.use('/chat', rateLimitChat, requireApiToken);
app.use(express.json({ limit: '256kb' }));

async function streamWithProvider(provider, apiKey, model, messages) {
  const client = createProviderClient(provider, apiKey);
  const maxTokens = provider === 'ally' ? 110000 : 2048;

  // Ally doesn't support streaming, handle separately
  if (provider === 'ally') {
    const response = await client.chat.completions.create({
      model,
      messages,
      stream: false,
      temperature: 0.7,
      max_tokens: maxTokens,
    });
    console.log('[Turbo API] Ally response:', JSON.stringify(response));
    // Convert non-streaming response to a readable stream
    const content = response.choices?.[0]?.message?.content || '';
    if (!content) {
      console.error('[Turbo API] Ally returned empty content:', JSON.stringify(response));
    }
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        if (content) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ content })}\n\n`));
        }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ done: true })}\n\n`));
        controller.close();
      },
    });
    return stream;
  }

  const response = await client.chat.completions.create({
    model,
    messages,
    stream: true,
    temperature: 0.7,
    max_tokens: maxTokens,
  });
  return response.body;
}

async function streamWithProviders(messages) {
  let lastError = new Error('No usable Ally, Gemini, or OpenRouter keys in preferences.json');

  for (const provider of PROVIDER_ORDER) {
    const config = readConfig();
    const keys = keysForProvider(config, provider);

    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      const model = modelForProvider(provider);

      try {
        console.log(`[Turbo API] Using ${provider} key ${index + 1} of ${keys.length}.`);
        const stream = await streamWithProvider(provider, key, model, messages);
        return { stream, provider };
      } catch (error) {
        lastError = error;
        const errorDetails = redactSensitiveFields(getErrorDetails(error));
        console.error(`[Turbo API] ${provider} request failed. ${JSON.stringify(errorDetails)}`);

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
  const { message, history = [] } = req.body || {};

  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'A non-empty message string is required' });
  }
  if (message.length > 20000) {
    return res.status(413).json({ error: 'Message is too long (maximum 20,000 characters)' });
  }
  if (!Array.isArray(history) || history.length > 30) {
    return res.status(400).json({ error: 'History must be an array of at most 30 messages' });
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
    console.log('[Turbo API] Streaming with provider:', provider);

    // Ally returns a pre-formatted SSE stream, just pipe it directly
    if (provider === 'ally') {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(decoder.decode(value, { stream: true }));
      }
      res.end();
      return;
    }

    // For Gemini and OpenRouter, parse the stream and reformat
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

    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
    res.end();
  } catch (error) {
    console.error('Chat error:', error);
    res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
    res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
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
