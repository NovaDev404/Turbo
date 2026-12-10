import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(__dirname));
const PREFERENCES_PATH = process.env.TURBO_PREFERENCES_PATH
  || path.join(ROOT, 'preferences.json');

let configCache = null;
let configCacheMtime = null;
const CONFIG_CACHE_TTL_MS = 1000;

function normalizeKeys(keys) {
  if (!Array.isArray(keys)) return [];
  return keys.filter(key => typeof key === 'string' && key.trim()).map(key => key.trim());
}

function readConfig() {
  if (!fs.existsSync(PREFERENCES_PATH)) {
    throw new Error(`Missing preferences file: ${PREFERENCES_PATH}`);
  }

  const stats = fs.statSync(PREFERENCES_PATH);
  const currentMtime = stats.mtimeMs;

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
  
  const tempPath = `${PREFERENCES_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tempPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
  fs.renameSync(tempPath, PREFERENCES_PATH);
  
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

export {
  PREFERENCES_PATH,
  normalizeKeys,
  readConfig,
  keysForProvider,
  modelForProvider,
  moveKeyToBottom,
  saveConfig,
  getErrorDetails,
  redactSensitiveFields,
};
