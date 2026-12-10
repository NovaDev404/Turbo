import { spawn } from 'child_process';
import fs from 'fs/promises';
import fssync from 'fs';
import dns from 'dns/promises';
import net from 'net';
import ipaddr from 'ipaddr.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { AttachmentBuilder, PermissionFlagsBits } from 'discord.js';
import { Agent as UndiciAgent } from 'undici';
import {
  withVisionKey,
  readConfig,
  modelForProvider,
  keysForProvider,
} from './src/providers/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = __dirname;
const VENV_PYTHON = path.join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
const PYTHON_EXECUTABLE = process.env.TURBO_PYTHON || (fssync.existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3');
const SANDBOX_ROOT = path.join(ROOT, 'sandbox');
const SCRIPTS_ROOT = path.join(ROOT, 'scripts');
const WEB_ROOT = '/var/www/sideloading/htdocs/bot';

const OWNER_USER_ID = process.env.OWNER_USER_ID || '1343335014502498388';
const MAX_DOWNLOAD_BYTES = Number(process.env.MAX_DOWNLOAD_BYTES || 50 * 1024 * 1024);
const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_BYTES || 20 * 1024 * 1024);
const MAX_CONTEXT_MESSAGES = 30;
const MAX_PROCESS_OUTPUT_BYTES = Number(process.env.MAX_PROCESS_OUTPUT_BYTES || 2 * 1024 * 1024);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 20000);
const MAX_REDIRECTS = Number(process.env.MAX_REDIRECTS || 5);
const ATTACHMENT_FETCH_ATTEMPTS = Math.max(1, Number.parseInt(process.env.ATTACHMENT_FETCH_ATTEMPTS || '3', 10) || 3);
const ATTACHMENT_FETCH_RETRY_DELAY_MS = Math.max(0, Number.parseInt(process.env.ATTACHMENT_FETCH_RETRY_DELAY_MS || '350', 10) || 0);
const ALLOWED_DOWNLOAD_DOMAINS = String(process.env.ALLOWED_DOWNLOAD_DOMAINS || '')
  .split(',')
  .map(item => item.trim().toLowerCase())
  .filter(Boolean);

const DOCKER_IMAGE = process.env.DOCKER_IMAGE || 'python:3';
const DOCKER_MEMORY_LIMIT = process.env.DOCKER_MEMORY_LIMIT || '512m';
const DOCKER_CPU_LIMIT = process.env.DOCKER_CPU_LIMIT || '1.0';
const DOCKER_PIDS_LIMIT = Number(process.env.DOCKER_PIDS_LIMIT || 128);
const DOCKER_TMPFS_SIZE = process.env.DOCKER_TMPFS_SIZE || '64m';
const ENABLE_DOCKER_ISOLATION = process.env.ENABLE_DOCKER_ISOLATION !== 'false';
const ALLOW_HOST_EXECUTION = process.env.ALLOW_HOST_EXECUTION === 'true';

const TEXT_FILE_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log', '.env',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.go',
  '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh',
  '.bash', '.zsh', '.sql', '.html', '.htm', '.css', '.scss', '.less',
  '.gitignore', '.dockerignore', '.editorconfig',
]);

const IMAGE_FILE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.avif', '.heic', '.heif',
]);

function ensureDirs() {
  if (!fssync.existsSync(SANDBOX_ROOT)) fssync.mkdirSync(SANDBOX_ROOT, { recursive: true });
}

ensureDirs();

function truncate(value, max = 12000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function pathInsideRoot(rootPath, candidatePath) {
  const normalizedRoot = path.normalize(rootPath);
  const normalizedCandidate = path.normalize(candidatePath);
  if (normalizedCandidate === normalizedRoot) return true;
  return normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`);
}

function isIpAddress(hostname) {
  return net.isIP(hostname) !== 0;
}

function ip4ToInt(ip) {
  const parts = ip.split('.').map(part => Number(part));
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + parts[3];
}

function inIpv4Range(ip, cidrBase, bits) {
  const value = ip4ToInt(ip);
  const base = ip4ToInt(cidrBase);
  if (value == null || base == null) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) === (base & mask);
}

function isPrivateOrLocalIp(ip) {
  try {
    let address = ipaddr.parse(String(ip));
    if (address.kind() === 'ipv6' && address.isIPv4MappedAddress()) {
      address = address.toIPv4Address();
    }
    return address.range() !== 'unicast';
  } catch {
    return true;
  }
}

function isBlockedHostname(hostname) {
  const lowered = String(hostname || '').toLowerCase();
  return lowered === 'localhost'
    || lowered.endsWith('.localhost')
    || lowered === 'localdomain'
    || lowered.endsWith('.localdomain');
}

function isAllowedDomain(hostname) {
  if (!ALLOWED_DOWNLOAD_DOMAINS.length) return true;
  const lowered = String(hostname || '').toLowerCase();
  return ALLOWED_DOWNLOAD_DOMAINS.some(domain => lowered === domain || lowered.endsWith(`.${domain}`));
}

function isDiscordCdnHostname(hostname) {
  const value = String(hostname || '').toLowerCase();
  return value === 'discord.com'
    || value.endsWith('.discord.com')
    || value === 'discordapp.com'
    || value.endsWith('.discordapp.com')
    || value === 'discordapp.net'
    || value.endsWith('.discordapp.net');
}

async function validateOutboundUrl(inputUrl) {
  let parsed;
  try {
    parsed = new URL(String(inputUrl || '').trim());
  } catch {
    throw new Error('Invalid URL');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Only http/https URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }
  if (isBlockedHostname(parsed.hostname)) {
    throw new Error('Blocked hostname');
  }
  if (!isAllowedDomain(parsed.hostname)) {
    throw new Error('Domain is not allowed by policy');
  }

  const hostname = String(parsed.hostname).replace(/^\[|\]$/g, '');
  if (isIpAddress(hostname)) {
    if (isPrivateOrLocalIp(hostname)) {
      throw new Error('Blocked private/local IP address');
    }
    const family = net.isIP(hostname);
    return {
      url: parsed,
      selectedAddress: hostname,
      selectedFamily: family,
      addresses: [{ address: hostname, family }],
    };
  }

  let addresses = [];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    const resolveError = new Error(
      'Could not resolve hostname "' + hostname + '"' +
      (error?.code ? ' (' + error.code + ')' : ''),
    );
    resolveError.cause = error;
    throw resolveError;
  }
  if (!addresses.length) {
    throw new Error('Could not resolve hostname');
  }
  if (addresses.some(record => isPrivateOrLocalIp(record.address))) {
    throw new Error('Resolved to blocked private/local IP address');
  }
  const safeAddresses = [...new Map(
    addresses.map(record => [record.address + "/" + record.family, {
      address: record.address,
      family: record.family,
    }]),
  ).values()];
  const selected = safeAddresses.find(record => record.family === 4) || safeAddresses[0];
  return {
    url: parsed,
    selectedAddress: selected.address,
    selectedFamily: selected.family,
    addresses: safeAddresses,
  };
}

function createPinnedDispatcher(hostname, addresses) {
  const expectedHostname = String(hostname || '').toLowerCase();
  const safeAddresses = Array.isArray(addresses) && addresses.length ? addresses : [];
  return new UndiciAgent({
    connect: {
      // Keep DNS pinning, but let Node try other already-validated public
      // CDN addresses if the first address is temporarily unreachable.
      autoSelectFamily: safeAddresses.length > 1,
      lookup: (lookupHostname, options, callback) => {
        const lowered = String(lookupHostname || '').toLowerCase();
        if (lowered !== expectedHostname) {
          callback(new Error('Unexpected DNS lookup hostname: ' + lookupHostname));
          return;
        }

        const familyMatches = options && options.family
          ? safeAddresses.filter(record => record.family === options.family)
          : safeAddresses;
        const records = familyMatches.length ? familyMatches : safeAddresses;

        if (options && options.all) {
          callback(null, records);
          return;
        }

        const selected = records.find(record => record.family === 4) || records[0];
        if (!selected) {
          callback(new Error('No validated DNS address available for ' + lookupHostname));
          return;
        }
        callback(null, selected.address, selected.family);
      },
    },
  });
}

async function fetchUrlToBuffer(inputUrl, {
  maxBytes = MAX_DOWNLOAD_BYTES,
  timeoutMs = REQUEST_TIMEOUT_MS,
  headers = {},
  maxRedirects = MAX_REDIRECTS,
} = {}) {
  let current = await validateOutboundUrl(inputUrl);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const isGitHub = current.url.hostname === 'github.com' || current.url.hostname.endsWith('.github.com');
    const isDiscordCdn = isDiscordCdnHostname(current.url.hostname);
    const dispatcher = isGitHub ? undefined : createPinnedDispatcher(
      String(current.url.hostname).replace(/^\[|\]$/g, ''),
      current.addresses || [{
        address: current.selectedAddress,
        family: current.selectedFamily,
      }],
    );
    try {
      const response = await fetch(current.url.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': (isGitHub || isDiscordCdn) ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' : 'TurboBot/1.0',
          ...headers,
        },
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`Redirect (${response.status}) missing Location header`);
        if (redirectCount >= maxRedirects) throw new Error('Too many redirects');
        await response.body?.cancel().catch(() => {});
        current = await validateOutboundUrl(new URL(location, current.url).toString());
        // Re-check isDiscordCdn for the new URL on next iteration
        continue;
      }

      if (!response.ok) {
        const isGitHub = current.url.hostname === 'github.com' || current.url.hostname.endsWith('.github.com');
        if (isGitHub && response.status === 403) {
          throw new Error(`GitHub blocked the request (403). The page may require authentication or be private.`);
        }
        const error = new Error(`Download failed (${response.status})`);
        error.status = response.status;
        throw error;
      }

      const contentLength = Number(response.headers.get('content-length'));
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        throw new Error(`Download is too large (${contentLength} bytes)`);
      }

      if (!response.body) {
        throw new Error('Download response has no body');
      }

      const chunks = [];
      let totalBytes = 0;
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          throw new Error(`Download is too large (${totalBytes} bytes)`);
        }
        chunks.push(chunk);
      }

      return {
        buffer: Buffer.concat(chunks),
        contentType: response.headers.get('content-type') || null,
        finalUrl: current.url.toString(),
      };
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (dispatcher) await dispatcher.close().catch(() => {});
    }
  }

  throw new Error('Too many redirects');
}

function decodeBufferToText(buffer, contentType = '') {
  const type = String(contentType || '').toLowerCase();
  const charsetMatch = type.match(/charset\s*=\s*([^;]+)/i);
  const charset = charsetMatch?.[1]?.trim()?.toLowerCase();
  if (charset && ['utf-8', 'utf8', 'us-ascii'].includes(charset)) {
    return buffer.toString('utf8');
  }
  return buffer.toString('utf8');
}

function stripHtmlToText(html = '') {
  const withoutScripts = String(html)
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, ' ')
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, ' ')
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, ' ');
  const text = withoutScripts
    .replace(/<[^>]+>/g, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\r/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text;
}

function extractHtmlTitle(html = '') {
  const match = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return '';
  return match[1].replace(/\s+/g, ' ').trim();
}

function killChildProcess(child) {
  if (!child || child.killed) return;
  if (typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, 'SIGKILL');
      return;
    } catch {
      // Fallback to killing the direct child only.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // Ignore process kill errors.
  }
}

function hasExceededOutputLimit(stdoutBytes, stderrBytes) {
  return (stdoutBytes + stderrBytes) > MAX_PROCESS_OUTPUT_BYTES;
}

function userCanViewChannel(channel, requester) {
  if (!requester) return false;
  if (!channel?.guild) {
    if (!channel?.isDMBased?.()) return false;
    const requesterId = String(requester.id || '');
    if (!requesterId) return false;
    const participantIds = new Set();
    if (channel.recipient?.id) participantIds.add(String(channel.recipient.id));
    if (channel.recipients?.values) {
      for (const user of channel.recipients.values()) {
        if (user?.id) participantIds.add(String(user.id));
      }
    }
    return participantIds.has(requesterId);
  }
  const permissions = channel.permissionsFor(requester);
  return Boolean(permissions?.has(PermissionFlagsBits.ViewChannel));
}

async function userCanReadChannelHistory(channel, message) {
  const requesterUser = message?.author || null;

  if (!channel?.guild) {
    if (!channel?.isDMBased?.() || !requesterUser?.id) return false;
    if (String(channel.id) !== String(message?.channelId || '')) return false;

    const participantIds = new Set();
    if (channel.recipient?.id) participantIds.add(String(channel.recipient.id));
    if (channel.recipients?.values) {
      for (const user of channel.recipients.values()) {
        if (user?.id) participantIds.add(String(user.id));
      }
    }
    return participantIds.has(String(requesterUser.id));
  }

  if (!requesterUser?.id) return false;

  // message.member belongs to the message's guild. When a request targets a
  // different guild/channel, resolve the requester in the target guild before
  // calculating permissions rather than passing a member from the wrong guild.
  let requesterMember = message?.member || null;
  if (requesterMember?.guild?.id !== channel.guild.id) {
    requesterMember = channel.guild.members.cache.get(String(requesterUser.id)) || null;
  }

  if (!requesterMember) {
    try {
      requesterMember = await channel.guild.members.fetch(String(requesterUser.id));
    } catch {
      return false;
    }
  }

  try {
    const permissions = channel.permissionsFor(requesterMember);
    return Boolean(
      permissions?.has(PermissionFlagsBits.ViewChannel)
      && permissions?.has(PermissionFlagsBits.ReadMessageHistory)
    );
  } catch {
    return false;
  }
}

async function assertCanReadChannelHistory(channel, message) {
  if (!(await userCanReadChannelHistory(channel, message))) {
    throw new Error('You do not have permission to read this channel history');
  }
}

function attachmentSandboxRootForMessage(message) {
  if (String(message?.author?.id) === String(OWNER_USER_ID)) {
    return SANDBOX_ROOT;
  }
  const safeUserId = sanitizeFilename(String(message?.author?.id || 'anonymous'), 'anonymous');
  return path.join(SANDBOX_ROOT, 'user_attachments', safeUserId);
}

function isSandboxRootPath(targetPath, sandboxRoot = SANDBOX_ROOT) {
  const normalized = path.normalize(targetPath);
  const normalizedRoot = path.normalize(sandboxRoot);
  return normalized === normalizedRoot;
}

function maskApiKey(key) {
  const value = String(key || '').trim();
  if (!value) return '';
  if (value.length <= 8) return `${value.slice(0, 2)}***${value.slice(-1)}`;
  return `${value.slice(0, 4)}***${value.slice(-4)}`;
}

async function checkGeminiApiKey(apiKey, model) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          role: 'user',
          parts: [{ text: 'ping' }],
        }],
      }),
      signal: controller.signal,
    });

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: body?.error?.message || `Gemini request failed (${response.status})`,
      };
    }

    return { ok: true, status: response.status };
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error?.name === 'AbortError' ? 'Gemini request timed out' : (error.message || String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkOpenRouterApiKey(apiKey, model) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: controller.signal,
    });

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: body?.error?.message || `OpenRouter request failed (${response.status})`,
      };
    }

    return { ok: true, status: response.status };
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error?.name === 'AbortError' ? 'OpenRouter request timed out' : (error.message || String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function checkAllyApiKey(apiKey, model) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch('https://ally.nabzclan.vip/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: model || 'ally-2-fast',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: controller.signal,
    });

    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      return {
        ok: false,
        status: response.status,
        error: body?.error?.message || `Ally request failed (${response.status})`,
      };
    }

    return { ok: true, status: response.status };
  } catch (error) {
    return {
      ok: false,
      status: null,
      error: error?.name === 'AbortError' ? 'Ally request timed out' : (error.message || String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonApi(url, options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 30000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      headers: {
        'User-Agent': 'TurboBot/1.0',
        Accept: 'application/json',
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    const text = await response.text();
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!response.ok) {
      return {
        error: typeof body === 'object' && body
          ? body.error || body.message || `API request failed (${response.status})`
          : `API request failed (${response.status})`,
        status: response.status,
        detail: typeof body === 'string' ? body : body,
      };
    }
    return body;
  } catch (error) {
    if (error?.name === 'AbortError') return { error: `API request timed out after ${timeoutMs}ms`, url };
    return { error: error.message || String(error), url };
  } finally {
    clearTimeout(timer);
  }
}

function runProcess(command, args, { cwd, input, timeoutMs = 30000, env } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd,
      env: env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const settle = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      killChildProcess(child);
      settle({
        ok: false,
        code: null,
        stdout: truncate(stdout, 8000),
        stderr: truncate(`${stderr}\n[timeout after ${timeoutMs}ms]`, 4000),
        error: `Timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (hasExceededOutputLimit(stdoutBytes, stderrBytes)) {
        killChildProcess(child);
        settle({
          ok: false,
          code: null,
          stdout: truncate(stdout, 8000),
          stderr: truncate(`${stderr}\n[output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes]`, 4000),
          error: `Process output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes`,
        });
        return;
      }
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      if (hasExceededOutputLimit(stdoutBytes, stderrBytes)) {
        killChildProcess(child);
        settle({
          ok: false,
          code: null,
          stdout: truncate(stdout, 8000),
          stderr: truncate(`${stderr}\n[output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes]`, 4000),
          error: `Process output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes`,
        });
        return;
      }
      stderr += chunk.toString();
    });
    child.on('error', error => {
      settle({
        ok: false,
        code: null,
        stdout: truncate(stdout, 8000),
        stderr: truncate(stderr, 4000),
        error: error.message,
      });
    });
    child.on('close', code => {
      settle({
        ok: code === 0,
        code,
        stdout: truncate(stdout, 12000),
        stderr: truncate(stderr, 4000),
      });
    });

    if (input != null) {
      child.stdin.write(typeof input === 'string' ? input : JSON.stringify(input));
    }
    child.stdin.end();
  });
}

async function resolvePathWithinRoot(rootPath, relativePath = '.') {
  const input = String(relativePath || '.');
  if (path.isAbsolute(input)) {
    throw new Error('Absolute paths are not allowed');
  }
  const cleaned = input.replace(/^\/+/, '');
  const rootResolved = path.resolve(rootPath);
  const resolved = path.resolve(rootResolved, cleaned);
  const normalized = path.normalize(resolved);
  const normalizedRoot = path.normalize(rootResolved);
  if (!(await pathInsideRoot(normalizedRoot, normalized))) {
    throw new Error('Path escapes the root');
  }

  const realRoot = await fs.realpath(rootResolved).catch(() => rootResolved);
  let probe = normalized;

  while (true) {
    try {
      const realProbe = await fs.realpath(probe);
      const suffix = path.relative(probe, normalized);
      const rebuilt = suffix && suffix !== '.' ? path.resolve(realProbe, suffix) : realProbe;
      if (!(await pathInsideRoot(realRoot, rebuilt))) {
        throw new Error('Path escapes the root (symlink)');
      }
      return rebuilt;
    } catch (error) {
      if (error?.code && error.code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(probe);
      if (parent === probe) {
        throw new Error('Path resolution failed');
      }
      probe = parent;
      if (!(await pathInsideRoot(normalizedRoot, probe))) {
        throw new Error('Path escapes the root');
      }
    }
  }
}

async function resolveSandboxPath(relativePath = '.', sandboxRoot = SANDBOX_ROOT) {
  return resolvePathWithinRoot(sandboxRoot, relativePath);
}

async function resolveWebPath(relativePath = '.') {
  return resolvePathWithinRoot(WEB_ROOT, relativePath);
}

function isWebRootPath(targetPath) {
  const normalized = path.normalize(targetPath);
  const normalizedRoot = path.normalize(WEB_ROOT);
  return normalized === normalizedRoot;
}


async function checkDockerAvailable() {
  try {
    const result = await runProcess('docker', ['--version'], { timeoutMs: 5000 });
    return result.ok;
  } catch {
    return false;
  }
}

let dockerAvailable = null;
async function isDockerAvailable() {
  if (dockerAvailable === null) {
    dockerAvailable = await checkDockerAvailable();
  }
  return dockerAvailable;
}

async function runInDocker({ command, args = [], cwd = SANDBOX_ROOT, input = null, timeoutMs = 30000, env = {} }) {
  const containerName = `turbo-sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const mountSource = cwd;
  const mountTarget = '/sandbox';

  const hostUid = process.getuid ? process.getuid() : 1000;
  const hostGid = process.getgid ? process.getgid() : 1000;

  const dockerArgs = [
    'run',
    '--rm',
    '--name', containerName,
    '--memory', DOCKER_MEMORY_LIMIT,
    '--cpus', DOCKER_CPU_LIMIT,
    '--pids-limit', String(DOCKER_PIDS_LIMIT),
    '--network=bridge',
    '--read-only',
    '--tmpfs', `/tmp:rw,noexec,nosuid,size=${DOCKER_TMPFS_SIZE}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user', `${hostUid}:${hostGid}`,
    '-v', `${mountSource}:${mountTarget}:rw`,
    '-w', mountTarget,
    DOCKER_IMAGE,
    ...command,
    ...args,
  ];

  const dockerEnv = {
    ...process.env,
    HOME: mountTarget,
    TMPDIR: '/tmp',
    ...env,
  };

  return new Promise((resolve) => {
    const child = spawn('docker', dockerArgs, {
      env: dockerEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const cleanupContainer = () => {
      const cleanup = spawn('docker', ['rm', '-f', containerName], {
        stdio: 'ignore',
        detached: false,
      });
      cleanup.on('error', () => {});
    };

    const settle = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      killChildProcess(child);
      cleanupContainer();
      settle({
        ok: false,
        code: null,
        stdout: truncate(stdout, 8000),
        stderr: truncate(`${stderr}\n[timeout after ${timeoutMs}ms]`, 4000),
        error: `Timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (hasExceededOutputLimit(stdoutBytes, stderrBytes)) {
        killChildProcess(child);
        cleanupContainer();
        settle({
          ok: false,
          code: null,
          stdout: truncate(stdout, 8000),
          stderr: truncate(`${stderr}\n[output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes]`, 4000),
          error: `Process output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes`,
        });
        return;
      }
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      if (hasExceededOutputLimit(stdoutBytes, stderrBytes)) {
        killChildProcess(child);
        cleanupContainer();
        settle({
          ok: false,
          code: null,
          stdout: truncate(stdout, 8000),
          stderr: truncate(`${stderr}\n[output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes]`, 4000),
          error: `Process output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes`,
        });
        return;
      }
      stderr += chunk.toString();
    });
    child.on('error', error => {
      cleanupContainer();
      settle({
        ok: false,
        code: null,
        stdout: truncate(stdout, 8000),
        stderr: truncate(stderr, 4000),
        error: error.message,
      });
    });
    child.on('close', code => {
      settle({
        ok: code === 0,
        code,
        stdout: truncate(stdout, 12000),
        stderr: truncate(stderr, 4000),
      });
    });

    if (input != null) {
      child.stdin.write(typeof input === 'string' ? input : JSON.stringify(input));
    }
    child.stdin.end();
  });
}

function sanitizeFilename(name, fallback = 'attachment') {
  const cleaned = String(name || fallback)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

function attachmentName(attachment) {
  return attachment?.name || attachment?.filename || attachment?.title || 'attachment';
}

function attachmentContentType(attachment) {
  return attachment?.contentType || attachment?.content_type || attachment?.mimeType || null;
}

function attachmentSize(attachment) {
  const size = Number(attachment?.size);
  return Number.isFinite(size) ? size : null;
}

function formatDiscordAttachment(attachment, discordMessage) {
  const url = attachment?.url || attachment?.proxyURL || attachment?.proxy_url || null;
  const proxyUrl = attachment?.proxyURL || attachment?.proxy_url || null;
  return {
    id: attachment?.id || null,
    name: attachmentName(attachment),
    url,
    proxy_url: proxyUrl && proxyUrl !== url ? proxyUrl : null,
    content_type: attachmentContentType(attachment),
    size: attachmentSize(attachment),
    width: attachment?.width || null,
    height: attachment?.height || null,
    message_id: discordMessage?.id || null,
    channel_id: discordMessage?.channelId || null,
    author_id: discordMessage?.author?.id || null,
    author_name: discordMessage?.author?.username || null,
    jump_url: discordMessage?.url || null,
  };
}

async function getContextMessages(context = {}) {
  const { client, message, contextMessages } = context;
  if (Array.isArray(contextMessages) && contextMessages.length) {
    return contextMessages.filter(Boolean);
  }

  const chain = [];
  const seen = new Set();
  let current = message;

  while (current && chain.length < MAX_CONTEXT_MESSAGES) {
    if (seen.has(current.id)) break;
    seen.add(current.id);
    chain.push(current);

    const referenceId = current.reference?.messageId;
    if (!referenceId || !current.channel?.messages?.fetch) break;

    try {
      current = typeof current.fetchReference === 'function'
        ? await current.fetchReference()
        : await current.channel.messages.fetch(referenceId);
    } catch {
      break;
    }
  }

  return chain.reverse();
}

function collectAttachmentCandidates(messages) {
  const candidates = [];
  for (const discordMessage of messages || []) {
    const values = discordMessage?.attachments?.values
      ? [...discordMessage.attachments.values()]
      : Array.isArray(discordMessage?.attachments)
        ? discordMessage.attachments
        : [];

    for (const attachment of values) {
      if (!attachment) continue;
      candidates.push({
        attachment,
        message: discordMessage,
        summary: formatDiscordAttachment(attachment, discordMessage),
      });
    }
  }
  return candidates;
}

function attachmentMatches(candidate, args = {}) {
  const { attachment, summary } = candidate;

  if (args.attachment_id && attachment?.id !== args.attachment_id && summary.id !== args.attachment_id) {
    return false;
  }

  if (args.filename) {
    const wanted = String(args.filename).toLowerCase();
    const names = [attachmentName(attachment), summary.name].filter(Boolean);
    if (!names.some(name => String(name).toLowerCase() === wanted)) return false;
  }

  if (args.url) {
    const wanted = String(args.url);
    const urls = [
      attachment?.url,
      attachment?.proxyURL,
      attachment?.proxy_url,
      summary.url,
      summary.proxy_url,
    ].filter(Boolean);
    if (!urls.includes(wanted)) return false;
  }

  return true;
}

async function resolveAttachmentCandidates(context, args = {}) {
  const messages = await getContextMessages(context);
  let scopedMessages = messages;

  if (args.message_id) {
    let target = messages.find(msg => String(msg.id) === String(args.message_id));
    const channelId = args.channel_id || context.message?.channelId;

    if (target && args.channel_id && String(target.channelId) !== String(args.channel_id)) {
      throw new Error('The requested message does not belong to the specified channel');
    }

    if (!target) {
      const channel = await context.client.channels.fetch(channelId);
      if (!channel?.isTextBased?.()) throw new Error('Channel is not text-based or not found');
      await assertCanReadChannelHistory(channel, context.message);
      try {
        target = await channel.messages.fetch(args.message_id);
      } catch (error) {
        if (isUnknownDiscordMessage(error)) throw unknownDiscordMessageError();
        throw error;
      }
    }
    scopedMessages = [target];
  } else if (args.channel_id) {
    const channel = await context.client.channels.fetch(args.channel_id);
    if (!channel?.isTextBased?.()) throw new Error('Channel is not text-based or not found');
    await assertCanReadChannelHistory(channel, context.message);
    scopedMessages = (await fetchChannelMessages(channel, { limit: 50 })).messages;
  }

  const candidates = collectAttachmentCandidates(scopedMessages).filter(candidate =>
    attachmentMatches(candidate, args)
  );

  if (!candidates.length && args.url) {
    let fallbackName = `attachment-${Date.now()}`;
    try {
      fallbackName = path.basename(new URL(args.url).pathname) || fallbackName;
    } catch {
      // Keep the generated fallback name; fetch will report invalid URLs.
    }
    const synthetic = {
      id: null,
      name: fallbackName,
      url: args.url,
      proxyURL: null,
      proxy_url: null,
      contentType: null,
      size: null,
    };
    candidates.push({
      attachment: synthetic,
      message: null,
      summary: formatDiscordAttachment(synthetic, null),
    });
  }

  return { candidates, messages: scopedMessages };
}

function attachmentCandidatesError(candidates, messages) {
  const available = collectAttachmentCandidates(messages).map(candidate => candidate.summary);
  return {
    error: candidates.length
      ? 'Multiple Discord attachments match. Pass attachment_id, filename, message_id, or url to choose one.'
      : 'No matching Discord attachment found.',
    candidates: candidates.slice(0, 10).map(candidate => candidate.summary),
    available_attachments: available.slice(0, 20),
  };
}

function isUnknownDiscordMessage(error) {
  return Number(error?.code || error?.rawError?.code) === 10008;
}

function unknownDiscordMessageError() {
  return new Error(
    'Discord could not find that message (10008: Unknown Message). It may have been deleted, or the channel/message ID may be incorrect. Ask the user to resend the attachment.',
  );
}

function formatDownloadError(error) {
  const parts = [];
  const seen = new Set();
  let current = error;
  while (current && parts.length < 4) {
    const code = current.code || current.errno || null;
    const message = typeof current.message === 'string' ? current.message.trim() : '';
    const detail = [code, message].filter(Boolean).join(': ');
    if (detail && !seen.has(detail)) {
      parts.push(detail);
      seen.add(detail);
    }
    current = current.cause;
  }
  return parts.join(' -> ') || 'unknown download error';
}

function isRetryableAttachmentError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  if (status) return status === 408 || status === 425 || status === 429 || status >= 500;

  const retryableCodes = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH',
    'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  ]);
  let current = error;
  while (current) {
    if (retryableCodes.has(String(current.code || ''))) return true;
    current = current.cause;
  }
  return error?.name === 'TypeError' && /fetch failed/i.test(error.message || '');
}

function isDiscordAttachmentUrlExpired(inputUrl, now = Date.now()) {
  try {
    const url = new URL(String(inputUrl));
    if (!url.hostname.endsWith('discordapp.com') && !url.hostname.endsWith('discordapp.net')) {
      return false;
    }
    const expires = url.searchParams.get('ex');
    if (!expires || !/^[0-9a-f]+$/i.test(expires)) return false;
    const expiresAt = Number.parseInt(expires, 16) * 1000;
    return Number.isFinite(expiresAt) && expiresAt <= now + 30000;
  } catch {
    return false;
  }
}

function attachmentUrlsForCandidate(candidate) {
  const attachment = candidate.attachment || {};
  return [...new Set([
    attachment.url,
    attachment.proxyURL,
    attachment.proxy_url,
    candidate.summary?.url,
    candidate.summary?.proxy_url,
  ].filter(Boolean))];
}

async function refreshDiscordAttachmentCandidate(candidate, context) {
  const message = candidate.message;
  const messageId = message?.id || candidate.summary?.message_id;
  const channelId = message?.channelId || message?.channel?.id || candidate.summary?.channel_id;

  if (!messageId || !channelId || !context?.client?.channels?.fetch) return null;

  const channel = await context.client.channels.fetch(String(channelId));
  if (!channel?.messages?.fetch) {
    throw new Error('Could not refresh the attachment URL because the source channel is unavailable');
  }

  await assertCanReadChannelHistory(channel, context.message);

  let refreshedMessage;
  try {
    refreshedMessage = await channel.messages.fetch(String(messageId));
  } catch (error) {
    if (isUnknownDiscordMessage(error)) throw unknownDiscordMessageError();
    throw new Error('Could not refresh the Discord attachment URL: ' + formatDownloadError(error));
  }

  const refreshedCandidates = collectAttachmentCandidates([refreshedMessage]);
  const attachmentId = candidate.attachment?.id || candidate.summary?.id;
  const filename = attachmentName(candidate.attachment);
  const refreshed = refreshedCandidates.find(item => (
    attachmentId && String(item.attachment?.id) === String(attachmentId)
  )) || refreshedCandidates.find(item => (
    filename && attachmentName(item.attachment) === filename
  ));

  if (!refreshed) {
    throw new Error(
      'The source Discord message still exists, but attachment "' + filename + '" is no longer attached to it.',
    );
  }

  return refreshed;
}

async function fetchAttachmentUrls(candidate, urls, failures) {
  for (const url of urls) {
    let hostname = 'attachment host';
    try {
      hostname = new URL(url).hostname;
    } catch {
      // fetchUrlToBuffer() will report invalid URLs.
    }

    for (let attempt = 1; attempt <= ATTACHMENT_FETCH_ATTEMPTS; attempt += 1) {
      try {
        const isDiscordCdn = isDiscordCdnHostname(hostname);
        const result = await fetchUrlToBuffer(url, {
          maxBytes: MAX_DOWNLOAD_BYTES,
          headers: isDiscordCdn ? {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          } : {},
        });
        return {
          ...result,
          contentType: result.contentType || attachmentContentType(candidate.attachment),
        };
      } catch (error) {
        failures.push(hostname + ': ' + formatDownloadError(error));
        if (attempt >= ATTACHMENT_FETCH_ATTEMPTS || !isRetryableAttachmentError(error)) break;
        const delay = ATTACHMENT_FETCH_RETRY_DELAY_MS * attempt;
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  return null;
}

async function fetchAttachmentBuffer(candidate, { context = null } = {}) {
  const originalUrls = attachmentUrlsForCandidate(candidate);
  if (!originalUrls.length) throw new Error('Attachment has no downloadable URL');

  const failures = [];
  const urlsAlreadyExpired = originalUrls.every(url => isDiscordAttachmentUrlExpired(url));
  let currentCandidate = candidate;
  let refreshed = false;

  // Refresh a cached signed URL before trying it if Discord's expiry passed.
  if (urlsAlreadyExpired && context) {
    currentCandidate = await refreshDiscordAttachmentCandidate(candidate, context) || candidate;
    refreshed = currentCandidate !== candidate;
  }

  const firstAttempt = await fetchAttachmentUrls(
    currentCandidate,
    attachmentUrlsForCandidate(currentCandidate),
    failures,
  );
  if (firstAttempt) return firstAttempt;

  // A fresh message fetch gives us newly signed CDN URLs. This also handles
  // cached attachment objects whose URL expired after entering Turbo's context.
  if (!refreshed && context) {
    const freshCandidate = await refreshDiscordAttachmentCandidate(candidate, context);
    if (freshCandidate) {
      const refreshedAttempt = await fetchAttachmentUrls(
        freshCandidate,
        attachmentUrlsForCandidate(freshCandidate),
        failures,
      );
      if (refreshedAttempt) return refreshedAttempt;
    }
  }

  throw new Error('Attachment download failed: ' + (failures.join('; ') || 'unknown error'));
}

async function pathExists(filePath) {
  try {
    await fs.stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function uniqueSandboxPath(relativePath, sandboxRoot = SANDBOX_ROOT) {
  const resolved = await resolveSandboxPath(relativePath, sandboxRoot);
  if (!(await pathExists(resolved))) {
    return { filePath: resolved, relativePath: path.relative(sandboxRoot, resolved) };
  }

  const relative = path.relative(sandboxRoot, resolved);
  const extension = path.extname(relative);
  const withoutExtension = relative.slice(0, relative.length - extension.length);

  for (let index = 1; index <= 1000; index += 1) {
    const candidateRelative = `${withoutExtension}-${index}${extension}`;
    const candidatePath = await resolveSandboxPath(candidateRelative, sandboxRoot);
    if (!(await pathExists(candidatePath))) {
      return { filePath: candidatePath, relativePath: candidateRelative };
    }
  }

  throw new Error('Could not find a unique sandbox filename');
}

async function saveBufferToSandbox({ buffer, filename, saveAs, unique = true, sandboxRoot = SANDBOX_ROOT }) {
  if (saveAs) {
    const filePath = await resolveSandboxPath(String(saveAs), sandboxRoot);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, buffer);
    return { filePath, path: path.relative(sandboxRoot, filePath), bytes: buffer.length };
  }

  const safeName = sanitizeFilename(filename);
  const candidate = path.join('attachments', safeName);
  const target = unique ? await uniqueSandboxPath(candidate, sandboxRoot) : {
    filePath: await resolveSandboxPath(candidate, sandboxRoot),
    relativePath: candidate,
  };

  await fs.mkdir(path.dirname(target.filePath), { recursive: true });
  await fs.writeFile(target.filePath, buffer);
  return { filePath: target.filePath, path: target.relativePath, bytes: buffer.length };
}

async function downloadDiscordAttachment(context, args = {}, options = {}) {
  const sandboxRoot = options.sandboxRoot || SANDBOX_ROOT;
  const { candidates, messages } = await resolveAttachmentCandidates(context, args);
  if (!candidates.length) return attachmentCandidatesError(candidates, messages);
  if (candidates.length > 1) return attachmentCandidatesError(candidates, messages);

  const candidate = candidates[0];
  const { buffer, contentType } = await fetchAttachmentBuffer(candidate, { context });
  const filename = candidate.summary?.name || args.filename || `attachment-${Date.now()}`;
  const saved = await saveBufferToSandbox({
    buffer,
    filename,
    saveAs: args.save_as,
    unique: !args.save_as,
    sandboxRoot,
  });

  return {
    ok: true,
    attachment_id: candidate.summary?.id || null,
    name: filename,
    path: saved.path,
    bytes: saved.bytes,
    content_type: contentType || candidate.summary?.content_type || null,
    message_id: candidate.summary?.message_id || null,
    channel_id: candidate.summary?.channel_id || null,
    buffer,
  };
}

async function analyzeDiscordMessageImages(context, {
  prompt = '',
  maxImages = 3,
  vision = withVisionKey,
} = {}) {
  const messages = await getContextMessages(context);
  const imageLimit = Math.min(5, Math.max(1, Number.parseInt(maxImages, 10) || 3));
  let candidates = [];

  // Only analyse images from the newest message in the reply chain that has
  // an image. This handles both direct uploads and replies to an image message
  // without repeatedly analysing every older attachment in the conversation.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const messageCandidates = collectAttachmentCandidates([messages[index]]).filter(candidate => {
      const filename = attachmentName(candidate.attachment) || candidate.summary?.name || '';
      const contentType = attachmentContentType(candidate.attachment) || candidate.summary?.content_type || '';
      return isImageAttachment(contentType, path.extname(filename).toLowerCase(), filename);
    });

    if (messageCandidates.length) {
      candidates = messageCandidates.slice(0, imageLimit);
      break;
    }
  }

  const analyses = [];
  for (const candidate of candidates) {
    const filename = attachmentName(candidate.attachment) || candidate.summary?.name || 'image attachment';
    const baseResult = {
      attachment_id: candidate.summary?.id || null,
      message_id: candidate.summary?.message_id || null,
      name: filename,
      kind: 'image',
    };

    try {
      const downloaded = await fetchAttachmentBuffer(candidate, { context });
      const buffer = downloaded?.buffer;
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error('Discord returned an empty image attachment');
      }
      if (buffer.length > MAX_IMAGE_BYTES) {
        throw new Error(`Image is too large to analyse (${buffer.length} bytes; limit ${MAX_IMAGE_BYTES} bytes)`);
      }

      const contentType = downloaded.contentType
        || attachmentContentType(candidate.attachment)
        || candidate.summary?.content_type
        || null;
      const mimeType = detectImageMimeType(buffer, contentType, filename);
      const userRequest = String(prompt || '').trim();
      const visionPrompt = [
        'Analyse the attached image and describe the actual visible content. Do not claim that no image was provided.',
        userRequest ? `The user asked: ${userRequest}` : 'Describe the image and read any clearly visible text.',
        `Attachment filename: ${filename}`,
      ].join('\n\n');

      const visionResult = await vision({
        prompt: visionPrompt,
        mimeType,
        base64Data: buffer.toString('base64'),
      });
      const description = typeof visionResult === 'string'
        ? visionResult.trim()
        : String(visionResult?.description || '').trim();

      if (!description) {
        throw new Error('The vision provider returned an empty image description');
      }

      analyses.push({
        ...baseResult,
        bytes: buffer.length,
        content_type: mimeType,
        provider: typeof visionResult === 'object' ? visionResult.provider || null : null,
        description,
      });
    } catch (error) {
      analyses.push({
        ...baseResult,
        error: error?.message || String(error),
      });
    }
  }

  return analyses;
}

function isTextContentType(contentType) {
  const type = String(contentType || '').toLowerCase();
  if (!type || type === 'application/octet-stream') return false;
  if (type === 'image/svg+xml') return true;
  if (type.startsWith('text/')) return true;
  return /(?:json|xml|csv|javascript|x-yaml|yaml|sql|html|css|markdown|x-sh|x-python)/.test(type);
}

function isProbablyText(buffer, contentType, extension) {
  const type = String(contentType || '').toLowerCase();
  if (type.startsWith('image/') && type !== 'image/svg+xml') return false;
  if (isTextContentType(type)) return true;
  if (TEXT_FILE_EXTENSIONS.has(extension)) return true;
  if (/(?:zip|pdf|octet-stream|msword|officedocument|vnd\.|audio\/|video\/)/.test(type)) return false;
  if (!buffer.length) return true;

  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0)) return false;
  const text = sample.toString('utf8');
  const replacements = (text.match(/�/g) || []).length;
  return replacements / Math.max(1, text.length) < 0.01;
}

function isImageAttachment(contentType, extension, filename = '') {
  const type = String(contentType || '').toLowerCase();
  if (type.startsWith('image/') && type !== 'image/svg+xml') return true;
  if (IMAGE_FILE_EXTENSIONS.has(extension)) return true;
  return IMAGE_FILE_EXTENSIONS.has(path.extname(String(filename || '')).toLowerCase());
}

function normalizeImageMime(contentType, filename = '') {
  const type = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  if (type.startsWith('image/') && type !== 'image/svg+xml') return type;
  const extension = path.extname(String(filename || '')).toLowerCase();
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.gif') return 'image/gif';
  if (extension === '.bmp') return 'image/bmp';
  if (extension === '.ico') return 'image/x-icon';
  if (extension === '.avif') return 'image/avif';
  if (extension === '.heic' || extension === '.heif') return 'image/heic';
  return 'image/png';
}

function detectImageMimeType(buffer, contentType = '', filename = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Image attachment is empty');
  }

  const prefix = buffer.subarray(0, 512).toString('utf8').replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<\?xml)/i.test(prefix)) {
    throw new Error('Downloaded attachment contains HTML/XML rather than image bytes. The CDN may have returned an error page.');
  }

  const isPng = buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isJpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const ascii = buffer.length >= 12 ? buffer.subarray(0, 16).toString('ascii') : '';
  const isGif = ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a');
  const isWebp = ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
  const isBmp = ascii.startsWith('BM');
  const isoBrand = buffer.length >= 12 && ascii.slice(4, 8) === 'ftyp' ? ascii.slice(8, 12) : '';
  const detected = isPng ? 'image/png'
    : isJpeg ? 'image/jpeg'
      : isGif ? 'image/gif'
        : isWebp ? 'image/webp'
          : isBmp ? 'image/bmp'
            : ['avif', 'avis'].includes(isoBrand) ? 'image/avif'
              : ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(isoBrand) ? 'image/heic'
                : null;

  if (detected) return detected;

  const declared = String(contentType || '').split(';', 1)[0].trim().toLowerCase();
  const extension = path.extname(String(filename || '')).toLowerCase();
  const expected = declared.startsWith('image/') ? declared : normalizeImageMime('', filename);

  if (expected === 'image/png' && extension === '.png') {
    throw new Error('Attachment is named or labelled as PNG, but its bytes do not contain a valid PNG signature.');
  }
  if (expected === 'image/jpeg' && ['.jpg', '.jpeg'].includes(extension)) {
    throw new Error('Attachment is named or labelled as JPEG, but its bytes do not contain a valid JPEG signature.');
  }

  return expected;
}

function toolDef(name, description, parameters, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties: parameters,
        required,
      },
    },
  };
}

const allUserTools = [
  toolDef(
    'discord_message_tool',
    'Discord message operations: search recent messages, get recent messages, get one message, or list text channels.',
    {
      action: { type: 'string', enum: ['search', 'recent_messages', 'get_message', 'list_channels'] },
      query: { type: 'string', description: 'Search text or channel-name filter' },
      channel_id: { type: 'string', description: 'Channel ID; defaults to current channel' },
      message_id: { type: 'string', description: 'Required for action=get_message' },
      author_id: { type: 'string', description: 'Optional author ID filter' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      scan: { type: 'integer', minimum: 50, maximum: 1000 },
    },
    ['action']
  ),
  toolDef(
    'web_tool',
    'Live web operations: search the web or read a URL as text.',
    {
      action: { type: 'string', enum: ['search', 'read'] },
      query: { type: 'string', description: 'Required for action=search' },
      url: { type: 'string', description: 'Required for action=read' },
      num_results: { type: 'integer', minimum: 1, maximum: 10 },
      max_chars: { type: 'integer', minimum: 500, maximum: 50000 },
    },
    ['action']
  ),
  toolDef(
    'attachment_tool',
    'Discord attachment operations: list, download, read, or analyse attachments. Incoming Discord images are automatically sent to a vision provider and their visual descriptions are added to the chat context. action=download only saves a file; use action=read or action=analyze for a saved or older image.',
    {
      action: { type: 'string', enum: ['list', 'list_message_attachments', 'download', 'read', 'analyze', 'attach'] },
      attachment_id: { type: 'string' },
      filename: { type: 'string' },
      url: { type: 'string', description: 'Direct attachment or image URL' },
      path: { type: 'string', description: 'Sandbox-relative image path for action=analyze' },
      save_as: { type: 'string' },
      name: { type: 'string', description: 'Optional filename override for action=attach' },
      message_id: { type: 'string' },
      channel_id: { type: 'string' },
      max_chars: { type: 'integer', minimum: 100, maximum: 100000 },
      prompt: { type: 'string', description: 'Optional image prompt' },
    },
    ['action']
  ),
  toolDef(
    'certificate_tool',
    'Certificate operations: list NexCerts, inspect one certificate, or check P12/mobileprovision URLs.',
    {
      action: { type: 'string', enum: ['list', 'get_details', 'check'] },
      status: { type: 'string', enum: ['all', 'signed', 'revoked', 'missingP12'] },
      amount: { type: 'integer', minimum: 1, maximum: 500 },
      cert_id: { type: 'integer' },
      missing_p12: { type: 'boolean' },
      p12_url: { type: 'string' },
      mobileprovision_url: { type: 'string' },
      password: { type: 'string' },
    },
    ['action']
  ),
  toolDef(
    'app_store_tool',
    'App Store operations: list recently added apps, search apps, or get an app detail record.',
    {
      action: { type: 'string', enum: ['recently_added', 'search', 'get_details'] },
      query: { type: 'string', description: 'Required for action=search' },
      id: { type: 'string', description: 'Required for action=detail' },
      page: { type: 'integer', minimum: 1, maximum: 1000000 },
      per_page: { type: 'integer', minimum: 1, maximum: 1000 },
    },
    ['action']
  ),
];

const ownerTools = [
  toolDef(
    'run_bash',
    'Run a bash command inside the Turbo sandbox directory. Use for shell tasks.',
    {
      command: { type: 'string', description: 'Bash command to run' },
      timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000 },
    },
    ['command']
  ),
  toolDef(
    'run_python',
    'Run a Python 3 code snippet inside the Turbo sandbox directory.',
    {
      code: { type: 'string', description: 'Python source code' },
      timeout_ms: { type: 'integer', minimum: 1000, maximum: 120000 },
    },
    ['code']
  ),
  toolDef(
    'file_operation',
    'Perform file operations in the sandbox: list, read, write, or delete files.',
    {
      action: { type: 'string', enum: ['list', 'read', 'write', 'delete'] },
      path: { type: 'string', description: 'Relative path inside the sandbox' },
      content: { type: 'string', description: 'File content (for write action)' },
      max_chars: { type: 'integer', minimum: 100, maximum: 100000, description: 'Max characters to read (for read action)' },
    },
    ['action', 'path']
  ),
  toolDef(
    'download_url_file',
    'Download a file/URL into the sandbox.',
    {
      url: { type: 'string' },
      filename: { type: 'string', description: 'Optional sandbox-relative filename' },
    },
    ['url']
  ),
  toolDef(
    'publish_to_web',
    'Copy a file from the sandbox to the web directory (/var/www/sideloading/htdocs/bot/) - Hosted at https://bot.sideloading.net/.',
    {
      path: { type: 'string', description: 'Source file path in sandbox' },
      name: { type: 'string', description: 'Optional filename in web directory (defaults to source filename)' },
    },
    ['path']
  ),
  toolDef(
    'web_file_operation',
    'Perform file operations in the web directory (/var/www/sideloading/htdocs/bot/): list, read, write, delete file, or delete folder.',
    {
      action: { type: 'string', enum: ['list', 'read', 'write', 'delete_file', 'delete_folder'] },
      path: { type: 'string', description: 'Relative path in web directory' },
      content: { type: 'string', description: 'File content (for write action)' },
      max_chars: { type: 'integer', minimum: 100, maximum: 100000, description: 'Max characters to read (for read action)' },
    },
    ['action', 'path']
  ),
  toolDef(
    'check_api_keys',
    'Check which AI provider API keys are currently working.',
    {}
  ),
];

function getToolsForUser(userId) {
  if (String(userId) === String(OWNER_USER_ID)) {
    return [...allUserTools, ...ownerTools];
  }
  return [...allUserTools];
}

function formatDiscordMessage(message) {
  return {
    id: message.id,
    channel_id: message.channelId,
    author: {
      id: message.author?.id,
      username: message.author?.username,
      display_name: message.author?.displayName || message.member?.displayName || message.author?.username,
    },
    content: message.content,
    created_at: message.createdAt?.toISOString?.() || null,
    attachments: [...(message.attachments?.values?.() || [])].map(att => ({
      id: att.id,
      name: att.name,
      url: att.url,
      content_type: att.contentType,
      size: att.size,
    })),
    jump_url: message.url,
  };
}

async function fetchChannelMessages(channel, { limit = 50, authorId = null, scan = null } = {}) {
  const scanLimit = Math.max(1, Number(scan || limit) || limit);
  const collected = [];
  const seen = new Set();
  let scanned = 0;
  let before = null;

  while (scanned < scanLimit) {
    const batchSize = Math.min(100, scanLimit - scanned);
    const batch = await channel.messages.fetch({
      limit: batchSize,
      ...(before ? { before } : {}),
    });
    const page = [...(batch?.values?.() || [])];
    if (!page.length) break;
    scanned += page.length;

    for (const msg of page) {
      if (!msg?.id || seen.has(String(msg.id))) continue;
      seen.add(String(msg.id));
      if (authorId && String(msg.author?.id) !== String(authorId)) continue;
      collected.push(msg);
    }

    // Discord message collections are normally newest-first. Use the smallest
    // snowflake as the next cursor so pagination doesn't depend on collection
    // insertion order or .last() implementation details.
    const oldest = page.reduce((result, msg) => {
      if (!result) return msg;
      try {
        return BigInt(msg.id) < BigInt(result.id) ? msg : result;
      } catch {
        return msg.createdTimestamp < result.createdTimestamp ? msg : result;
      }
    }, null);
    const nextBefore = oldest?.id ? String(oldest.id) : null;
    if (!nextBefore || nextBefore === before || page.length < batchSize) break;
    before = nextBefore;
  }

  return {
    messages: collected.sort((a, b) =>
      (Number(b.createdTimestamp) || 0) - (Number(a.createdTimestamp) || 0)
    ),
    scanned,
  };
}

async function executeTool(name, args = {}, context) {
  const {
    client,
    message,
    outboundFiles,
  } = context;

  const ownerToolNames = new Set([
    'run_bash',
    'run_python',
    'file_operation',
    'download_url_file',
    'publish_to_web',
    'web_file_operation',
    'check_api_keys',
  ]);

  if (ownerToolNames.has(name) && String(message?.author?.id) !== String(OWNER_USER_ID)) {
    return { error: `Tool not allowed for this user: ${name}` };
  }

  try {
    switch (name) {
      case 'discord_message_tool': {
        const action = String(args.action || '');

        if (action === 'search') {
          const channelId = args.channel_id || message.channelId;
          const channel = await client.channels.fetch(channelId);
          if (!channel?.isTextBased?.()) return { error: 'Channel is not text-based or not found' };
          await assertCanReadChannelHistory(channel, message);
          const query = String(args.query || '').toLowerCase();
          if (!query) return { error: 'query is required' };
          const scan = Math.min(Math.max(Number(args.scan) || 300, 50), 1000);
          const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
          const { messages, scanned } = await fetchChannelMessages(channel, { scan, authorId: args.author_id || null });
          const matches = messages.filter(msg => (msg.content || '').toLowerCase().includes(query))
            .slice(0, limit).map(formatDiscordMessage);
          return { query: args.query, scanned, count: matches.length, matches };
        }

        if (action === 'recent_messages') {
          const channelId = args.channel_id || message.channelId;
          const channel = await client.channels.fetch(channelId);
          if (!channel?.isTextBased?.()) return { error: 'Channel is not text-based or not found' };
          await assertCanReadChannelHistory(channel, message);
          const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
          const { messages } = await fetchChannelMessages(channel, { limit, authorId: args.author_id || null });
          return { channel_id: channelId, count: messages.length, messages: messages.map(formatDiscordMessage) };
        }

        if (action === 'get_message') {
          if (!args.message_id) return { error: 'message_id is required' };
          const channelId = args.channel_id || message.channelId;
          const channel = await client.channels.fetch(channelId);
          if (!channel?.isTextBased?.()) return { error: 'Channel is not text-based or not found' };
          await assertCanReadChannelHistory(channel, message);
          const msg = await channel.messages.fetch(args.message_id);
          return formatDiscordMessage(msg);
        }

        if (action === 'list_channels') {
          if (!message.guild) return { error: 'Not in a guild' };
          const query = String(args.query || '').toLowerCase();
          const requester = message.member || message.author;
          let channelCollection;
          try {
            channelCollection = await message.guild.channels.fetch();
          } catch {
            channelCollection = message.guild.channels.cache;
          }
          const channels = [...(channelCollection?.values?.() || [])]
            .filter(ch => ch?.isTextBased?.())
            .filter(ch => userCanViewChannel(ch, requester))
            .filter(ch => !query || String(ch.name || '').toLowerCase().includes(query))
            .slice(0, 50).map(ch => ({ id: ch.id, name: ch.name, type: ch.type }));
          return { count: channels.length, channels };
        }

        return { error: `Unknown Discord message action: ${action}` };
      }

      case 'web_tool': {
        const action = String(args.action || '');

        if (action === 'search') {
          const query = String(args.query || '').trim();
          if (!query) return { error: 'query is required' };
          const result = await runProcess(PYTHON_EXECUTABLE, [path.join(SCRIPTS_ROOT, 'web_search.py')], {
            cwd: ROOT,
            input: { query, num_results: args.num_results || 5 },
            timeoutMs: 45000,
          });
          if (!result.ok && !result.stdout) return { error: result.error || result.stderr || 'web_search failed' };
          try {
            return JSON.parse(result.stdout);
          } catch {
            return { error: 'Failed to parse web_search output', raw: truncate(result.stdout || result.stderr) };
          }
        }

        if (action === 'read') {
          const url = String(args.url || '').trim();
          if (!url) return { error: 'url is required' };
          const maxChars = Math.min(Math.max(Number(args.max_chars) || 12000, 500), 50000);
          let downloaded;
          try {
            downloaded = await fetchUrlToBuffer(url, {
              maxBytes: Math.max(MAX_DOWNLOAD_BYTES, maxChars * 4),
              timeoutMs: 60000, // Increased from 45s to 60s for slow sites like GitHub
              headers: {
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              },
            });
          } catch (error) {
            return { error: `Failed to fetch ${url}: ${error.message || String(error)}` };
          }

          const contentType = downloaded.contentType || '';
          const textBody = decodeBufferToText(downloaded.buffer, contentType);
          const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType) || textBody.trimStart().startsWith('<');

          if (!isHtml) {
            return {
              url: downloaded.finalUrl,
              status: 200,
              content_type: contentType,
              text: textBody.slice(0, maxChars),
              truncated: textBody.length > maxChars,
            };
          }

          const title = extractHtmlTitle(textBody);
          const renderedText = stripHtmlToText(textBody);
          return {
            url: downloaded.finalUrl,
            status: 200,
            content_type: contentType,
            title,
            text: renderedText.slice(0, maxChars),
            truncated: renderedText.length > maxChars,
          };
        }

        return { error: `Unknown web action: ${action}` };
      }

      case 'run_bash': {
        const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 30000, 1000), 120000);
        const command = String(args.command || '');

        if (ENABLE_DOCKER_ISOLATION) {
          if (!await isDockerAvailable()) {
            return { error: 'Docker isolation is required but Docker is unavailable. Refusing host execution.' };
          }
          return await runInDocker({
            command: ['sh', '-lc', command],
            cwd: SANDBOX_ROOT,
            timeoutMs,
            env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' },
          });
        }

        if (!ALLOW_HOST_EXECUTION) {
          return { error: 'Host execution is disabled. Enable Docker isolation or set ALLOW_HOST_EXECUTION=true for local-only use.' };
        }

        const result = await runProcess('bash', ['-lc', command], {
          cwd: SANDBOX_ROOT,
          timeoutMs,
          env: {
            ...process.env,
            HOME: SANDBOX_ROOT,
            TMPDIR: SANDBOX_ROOT,
          },
        });
        return result;
      }

      case 'run_python': {
        const timeoutMs = Math.min(Math.max(Number(args.timeout_ms) || 30000, 1000), 120000);
        const code = String(args.code || '');

        if (ENABLE_DOCKER_ISOLATION) {
          if (!await isDockerAvailable()) {
            return { error: 'Docker isolation is required but Docker is unavailable. Refusing host execution.' };
          }
          const codeFile = await resolveSandboxPath('.turbo-python-input.py');
          await fs.writeFile(codeFile, code, 'utf8');
          const result = await runInDocker({
            command: ['python3', '-u', '/sandbox/.turbo-python-input.py'],
            cwd: SANDBOX_ROOT,
            timeoutMs,
            env: { PYTHONDONTWRITEBYTECODE: '1', PATH: '/usr/local/bin:/usr/bin:/bin' },
          });
          await fs.unlink(codeFile).catch(() => {});
          return result;
        }

        if (!ALLOW_HOST_EXECUTION) {
          return { error: 'Host execution is disabled. Enable Docker isolation or set ALLOW_HOST_EXECUTION=true for local-only use.' };
        }

        const result = await runProcess('python3', ['-'], {
          cwd: SANDBOX_ROOT,
          input: code,
          timeoutMs,
          env: {
            ...process.env,
            HOME: SANDBOX_ROOT,
            TMPDIR: SANDBOX_ROOT,
            PYTHONDONTWRITEBYTECODE: '1',
          },
        });
        return result;
      }

      case 'file_operation': {
        const action = String(args.action || '').toLowerCase();
        const filePath = await resolveSandboxPath(args.path || '.');

        switch (action) {
          case 'list': {
            const entries = await fs.readdir(filePath, { withFileTypes: true });
            return {
              path: args.path || '.',
              entries: entries.map(entry => ({
                name: entry.name,
                type: entry.isDirectory() ? 'directory' : 'file',
              })),
            };
          }
          case 'read': {
            const stat = await fs.stat(filePath);
            if (!stat.isFile()) return { error: 'Not a file' };
            if (stat.size > MAX_DOWNLOAD_BYTES) {
              return { error: `File is too large to read (${stat.size} bytes). Use run_bash or run_python to process it.` };
            }
            const maxChars = Math.min(Math.max(Number(args.max_chars) || 20000, 100), 100000);
            const content = await fs.readFile(filePath, 'utf8');
            return {
              path: args.path,
              bytes: stat.size,
              truncated: content.length > maxChars,
              content: content.slice(0, maxChars),
            };
          }
          case 'write': {
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await fs.writeFile(filePath, String(args.content ?? ''), 'utf8');
            return { ok: true, path: args.path, bytes: Buffer.byteLength(String(args.content ?? ''), 'utf8') };
          }
          case 'delete': {
            if (isSandboxRootPath(filePath)) {
              return { error: 'Refusing to delete the sandbox root directory' };
            }
            const stat = await fs.stat(filePath);
            if (stat.isDirectory()) {
              await fs.rm(filePath, { recursive: true, force: true });
            } else {
              await fs.unlink(filePath);
            }
            return { ok: true, path: args.path };
          }
          default:
            return { error: `Unknown action: ${action}. Use: list, read, write, or delete` };
        }
      }

      case 'download_url_file': {
        let downloaded;
        try {
          downloaded = await fetchUrlToBuffer(args.url, { maxBytes: MAX_DOWNLOAD_BYTES });
        } catch (error) {
          return { error: error.message || String(error) };
        }
        const buffer = downloaded.buffer;
        let fallbackName = `download-${Date.now()}`;
        try {
          fallbackName = path.basename(new URL(args.url).pathname) || fallbackName;
        } catch {
          return { error: 'Invalid URL' };
        }
        const filename = sanitizeFilename(args.filename || fallbackName);
        const filePath = await resolveSandboxPath(filename);
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, buffer);
        return { ok: true, path: filename, bytes: buffer.length, content_type: downloaded.contentType };
      }

      case 'publish_to_web': {
        const sourceArg = String(args.path || '').trim();
        if (!sourceArg) return { error: 'path is required' };

        const sourcePath = await resolveSandboxPath(sourceArg);
        const sourceStat = await fs.stat(sourcePath);
        if (!sourceStat.isFile()) return { error: 'Source is not a file' };

        const targetArg = args.name == null || String(args.name).trim() === ''
          ? path.basename(sourcePath)
          : String(args.name).trim();
        const targetPath = await resolveWebPath(targetArg);

        await fs.mkdir(path.dirname(targetPath), { recursive: true });
        await fs.copyFile(sourcePath, targetPath);

        return {
          ok: true,
          name: path.relative(WEB_ROOT, targetPath),
          source: path.relative(SANDBOX_ROOT, sourcePath),
          bytes: sourceStat.size,
          url: `https://bot.sideloading.net/${path.relative(WEB_ROOT, targetPath).split(path.sep).join('/')}`,
        };
      }

      case 'web_file_operation': {
        const action = String(args.action || '').toLowerCase();
        const targetArg = String(args.path || '.');
        const targetPath = await resolveWebPath(targetArg);

        switch (action) {
          case 'list': {
            const stat = await fs.stat(targetPath);
            if (!stat.isDirectory()) return { error: 'Not a directory' };
            const entries = await fs.readdir(targetPath, { withFileTypes: true });
            return {
              path: targetArg,
              entries: entries.map(entry => ({
                name: entry.name,
                type: entry.isDirectory() ? 'directory' : 'file',
              })),
            };
          }
          case 'read': {
            const stat = await fs.stat(targetPath);
            if (!stat.isFile()) return { error: 'Not a file' };
            if (stat.size > MAX_DOWNLOAD_BYTES) {
              return { error: `File is too large to read (${stat.size} bytes).` };
            }
            const maxChars = Math.min(Math.max(Number(args.max_chars) || 20000, 100), 100000);
            const content = await fs.readFile(targetPath, 'utf8');
            return {
              path: targetArg,
              bytes: stat.size,
              truncated: content.length > maxChars,
              content: content.slice(0, maxChars),
            };
          }
          case 'write': {
            await fs.mkdir(path.dirname(targetPath), { recursive: true });
            const content = String(args.content ?? '');
            await fs.writeFile(targetPath, content, 'utf8');
            return {
              ok: true,
              path: targetArg,
              bytes: Buffer.byteLength(content, 'utf8'),
            };
          }
          case 'delete_file': {
            const stat = await fs.stat(targetPath);
            if (!stat.isFile()) return { error: 'Not a file' };
            await fs.unlink(targetPath);
            return { ok: true, path: targetArg };
          }
          case 'delete_folder': {
            const stat = await fs.stat(targetPath);
            if (!stat.isDirectory()) return { error: 'Not a directory' };
            if (isWebRootPath(targetPath)) {
              return { error: 'Refusing to delete the web root directory' };
            }
            await fs.rm(targetPath, { recursive: true, force: true });
            return { ok: true, path: targetArg };
          }
          default:
            return { error: `Unknown action: ${action}. Use: list, read, write, delete_file, or delete_folder` };
        }
      }

      case 'attachment_tool': {
        const action = String(args.action || '');
        const attachmentSandboxRoot = attachmentSandboxRootForMessage(message);
        await fs.mkdir(attachmentSandboxRoot, { recursive: true });

        if (action === 'list') {
          const messages = await getContextMessages(context);
          const attachments = collectAttachmentCandidates(messages).map(candidate => candidate.summary);
          return { count: attachments.length, attachments: attachments.slice(-100) };
        }

        if (action === 'list_message_attachments') {
          let target = message;
          if (args.message_id) {
            const channelId = args.channel_id || message.channelId;
            const channel = await client.channels.fetch(channelId);
            if (!channel?.isTextBased?.()) return { error: 'Channel is not text-based or not found' };
            await assertCanReadChannelHistory(channel, message);
            try {
              target = await channel.messages.fetch(args.message_id);
            } catch (error) {
              if (isUnknownDiscordMessage(error)) throw unknownDiscordMessageError();
              throw error;
            }
          }
          return {
            message_id: target.id,
            channel_id: target.channelId,
            attachments: [...(target.attachments?.values?.() || [])].map(attachment =>
              formatDiscordAttachment(attachment, target)
            ),
          };
        }

        if (action === 'download') {
          const result = await downloadDiscordAttachment(context, args, { sandboxRoot: attachmentSandboxRoot });
          if (result.error) return result;
          const { buffer, ...publicResult } = result;
          return publicResult;
        }

        if (action === 'read') {
          const maxChars = Math.min(Math.max(Number(args.max_chars) || 20000, 100), 100000);
          let buffer;
          let meta;

          // First try to find the file in the sandbox
          const sandboxPath = args.path || args.filename || args.name;
          if (sandboxPath) {
            try {
              const filePath = await resolveSandboxPath(sandboxPath, attachmentSandboxRoot);
              const stat = await fs.stat(filePath);
              if (stat.isFile()) {
                buffer = await fs.readFile(filePath);
                meta = {
                  ok: true,
                  name: path.basename(filePath),
                  path: path.relative(attachmentSandboxRoot, filePath),
                  bytes: stat.size,
                  content_type: null,
                  kind: 'sandbox_file',
                };
              }
            } catch {
              // File not found in sandbox, continue to Discord attachment download
            }
          }

          // If not found in sandbox, try Discord attachment download
          if (!buffer) {
            const downloaded = await downloadDiscordAttachment(context, args, { sandboxRoot: attachmentSandboxRoot });
            if (downloaded.error) return downloaded;
            buffer = downloaded.buffer;
            meta = downloaded;
            delete meta.buffer;
          }

          const extension = path.extname(meta.path || meta.name || '').toLowerCase();
          const contentType = meta.content_type || '';

          if (isImageAttachment(contentType, extension, meta.name)) {
            if (buffer.length > MAX_IMAGE_BYTES) return { ...meta, kind: 'image', error: 'Image is too large to analyze' };
            const prompt = args.prompt || 'Describe this image in detail and note any important text or UI.';
            try {
              const mimeType = detectImageMimeType(buffer, contentType, meta.name || meta.path);
              const { description, provider } = await withVisionKey({
                prompt,
                mimeType,
                base64Data: buffer.toString('base64'),
              });
              return { ...meta, kind: 'image', description, provider, mime_type: mimeType };
            } catch (error) {
              return { ...meta, kind: 'image', error: error.message || String(error) };
            }
          }

          if (isProbablyText(buffer, contentType, extension)) {
            const content = buffer.toString('utf8');
            return { ...meta, kind: 'text', truncated: content.length > maxChars, content: content.slice(0, maxChars) };
          }

          return { ...meta, kind: 'binary', note: 'Binary attachment saved to the sandbox.' };
        }

        if (action === 'analyze') {
          let buffer;
          let mimeType = 'image/png';
          let savedPath = null;
          let attachmentId = null;
          let sourceName = args.path || args.url || '';

          if (args.path) {
            const filePath = await resolveSandboxPath(args.path, attachmentSandboxRoot);
            const stat = await fs.stat(filePath);
            if (!stat.isFile()) return { error: 'Not a file' };
            if (stat.size > MAX_IMAGE_BYTES) return { error: 'Image is too large to analyze' };
            buffer = await fs.readFile(filePath);
            mimeType = normalizeImageMime(null, args.path);
          } else if (args.attachment_id || args.filename || args.message_id) {
            const downloaded = await downloadDiscordAttachment(context, args, { sandboxRoot: attachmentSandboxRoot });
            if (downloaded.error) return downloaded;
            buffer = downloaded.buffer;
            mimeType = normalizeImageMime(downloaded.content_type, downloaded.name);
            savedPath = downloaded.path;
            attachmentId = downloaded.attachment_id;
            sourceName = downloaded.name;
          } else if (args.url) {
            try {
              const downloaded = await fetchUrlToBuffer(args.url, { maxBytes: MAX_IMAGE_BYTES });
              buffer = downloaded.buffer;
              mimeType = normalizeImageMime(downloaded.contentType, args.url);
            } catch (error) {
              return { error: error.message || String(error) };
            }
          } else {
            return { error: 'Provide path, url, attachment_id, filename, or message_id' };
          }

          if (buffer.length > MAX_IMAGE_BYTES) {
            return { path: savedPath, attachment_id: attachmentId, error: 'Image is too large to analyze' };
          }

          try {
            mimeType = detectImageMimeType(buffer, mimeType, sourceName);
          } catch (error) {
            return {
              path: savedPath,
              attachment_id: attachmentId,
              bytes: buffer.length,
              error: error.message || String(error),
            };
          }

          const prompt = args.prompt || 'Describe this image in detail and note any important text or UI.';
          try {
            const { description, provider } = await withVisionKey({
              prompt,
              mimeType,
              base64Data: buffer.toString('base64'),
            });
            return {
              description,
              source: sourceName,
              provider,
              bytes: buffer.length,
              mime_type: mimeType,
              ...(savedPath ? { path: savedPath, attachment_id: attachmentId } : {}),
            };
          } catch (error) {
            return { error: error.message || String(error), ...(savedPath ? { path: savedPath, attachment_id: attachmentId } : {}) };
          }
        }

        if (action === 'attach') {
          const fileArg = String(args.path || '').trim();
          if (!fileArg) return { error: 'path is required' };
          const filePath = await resolveSandboxPath(fileArg, attachmentSandboxRoot);
          const stat = await fs.stat(filePath);
          if (!stat.isFile()) return { error: 'Not a file' };

          const attachmentNameOverride = args.name == null ? '' : String(args.name).trim();
          const attachmentNameValue = attachmentNameOverride || path.basename(filePath);
          const attachmentName = sanitizeFilename(attachmentNameValue, path.basename(filePath));

          if (!Array.isArray(outboundFiles)) {
            return { error: 'Attachment queue is unavailable in this context' };
          }

          outboundFiles.push(new AttachmentBuilder(filePath, { name: attachmentName }));
          return {
            ok: true,
            queued: attachmentName,
            path: path.relative(attachmentSandboxRoot, filePath),
            bytes: stat.size,
          };
        }

        return { error: `Unknown attachment action: ${action}` };
      }

      case 'certificate_tool': {
        const action = String(args.action || '').trim();
        if (action === 'list') {
          const status = String(args.status || 'all');
          const amount = args.amount == null ? null : Math.min(Math.max(Number(args.amount) || 1, 1), 500);
          const encodedStatus = encodeURIComponent(status);
          const url = amount
            ? `https://api.sideloading.net/api/certificates/list/${encodedStatus}/${amount}`
            : `https://api.sideloading.net/api/certificates/list/${encodedStatus}`;
          const result = await fetchJsonApi(url, { timeoutMs: 30000 });
          if (result?.error) return result;
          return { status, count: Array.isArray(result) ? result.length : null, certificates: result };
        }

        if (action === 'get_details' || action === 'check') {
          let p12Url = args.p12_url ? String(args.p12_url).trim() : '';
          let mobileprovisionUrl = args.mobileprovision_url ? String(args.mobileprovision_url).trim() : '';
          let password = args.password == null ? '' : String(args.password).trim();

          if (action === 'get_details' && args.cert_id != null) {
            const certId = Number(args.cert_id);
            if (!Number.isInteger(certId) || certId < 1) return { error: 'cert_id must be a positive integer' };
            if (args.missing_p12) {
              mobileprovisionUrl = `https://api.sideloading.net/api/certificates/download/missingP12/${certId}/cert.mobileprovision`;
            } else {
              p12Url = `https://api.sideloading.net/api/certificates/download/${certId}/cert.p12`;
              mobileprovisionUrl = `https://api.sideloading.net/api/certificates/download/${certId}/cert.mobileprovision`;
              if (!password) {
                const passwordResult = await fetchJsonApi(
                  `https://api.sideloading.net/api/certificates/download/${certId}/password`,
                  { timeoutMs: 30000 }
                );
                if (passwordResult?.error) return passwordResult;
                password = String(passwordResult == null ? '' : passwordResult).trim();
              }
            }
          }

          if (!p12Url && !mobileprovisionUrl) {
            return { error: 'Provide cert_id, p12_url, or mobileprovision_url' };
          }
          if (p12Url && !password) {
            return { error: 'password is required when checking a P12 file' };
          }

          const form = new FormData();
          if (p12Url) {
            form.append('p12_url', p12Url);
            form.append('password', password);
          }
          if (mobileprovisionUrl) form.append('mobileprovision_url', mobileprovisionUrl);

          const result = await fetchJsonApi('https://api.sideloading.net/api/certchecker/checkCert', {
            method: 'POST',
            body: form,
            timeoutMs: 60000,
          });
          if (result?.error) return result;
          return { ok: true, ...(action === 'get_details' ? { certificate: result } : {}) };
        }

        return { error: `Unknown certificate action: ${action}` };
      }

      case 'app_store_tool': {
        const action = String(args.action || '').trim();
        const page = Math.min(Math.max(Number(args.page) || 1, 1), 1000000);
        const perPage = Math.min(Math.max(Number(args.per_page) || 50, 1), 1000);

        if (action === 'recently_added') {
          const params = new URLSearchParams({ page: String(page), perPage: String(perPage) });
          const result = await fetchJsonApi(`https://store.sideloading.net/api/apps?${params}`, { timeoutMs: 30000 });
          if (result?.error) return result;
          return result;
        }

        if (action === 'search') {
          const query = String(args.query || '').trim();
          if (!query) return { error: 'query is required' };
          const params = new URLSearchParams({ page: String(page), perPage: String(perPage), search: query });
          const result = await fetchJsonApi(`https://store.sideloading.net/api/apps?${params}`, { timeoutMs: 30000 });
          if (result?.error) return result;
          return result;
        }

        if (action === 'get_details') {
          const id = String(args.id || '').trim();
          if (!id) return { error: 'id is required' };
          const params = new URLSearchParams({ id });
          const result = await fetchJsonApi(`https://store.sideloading.net/api/detail?${params}`, { timeoutMs: 30000 });
          if (result?.error) return result;
          return result;
        }

        return { error: `Unknown App Store action: ${action}` };
      }

      case 'check_api_keys': {
        const config = readConfig();
        const providers = ['ally', 'gemini', 'openrouter'];
        const checks = [];

        for (const provider of providers) {
          const model = modelForProvider(provider);
          const keys = keysForProvider(config, provider);
          for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index];
            let outcome;
            if (provider === 'ally') {
              outcome = await checkAllyApiKey(key, model);
            } else if (provider === 'gemini') {
              outcome = await checkGeminiApiKey(key, model);
            } else {
              outcome = await checkOpenRouterApiKey(key, model);
            }
            checks.push({
              provider,
              model,
              index: index + 1,
              key: maskApiKey(key),
              ...outcome,
            });
          }
        }

        const byProvider = providers.map(provider => {
          const providerChecks = checks.filter(check => check.provider === provider);
          const working = providerChecks.filter(check => check.ok);
          return {
            provider,
            model: modelForProvider(provider),
            total_keys: providerChecks.length,
            working_keys: working.length,
            has_working_key: working.length > 0,
            first_working_key: working[0]?.key || null,
          };
        });

        return {
          ok: byProvider.some(item => item.has_working_key),
          providers: byProvider,
          checks,
        };
      }

      default:
        return { error: `Unknown tool: ${name}` };
    }
  } catch (error) {
    console.error(`[Turbo] Discord/tool operation ${name} failed:`, error);
    return {
      error: error.message || String(error),
      code: error.code || null,
    };
  }
}

export {
  downloadDiscordAttachment,
  analyzeDiscordMessageImages,
  fetchAttachmentBuffer,
  isDiscordAttachmentUrlExpired,
  isDiscordCdnHostname,
  getContextMessages,
  resolveAttachmentCandidates,
  runProcess,
  executeTool,
  fetchJsonApi,
  isDockerAvailable,
  runInDocker,
  saveBufferToSandbox,
  toolDef,
  allUserTools,
  ownerTools,
  getToolsForUser,
  formatDiscordMessage,
  fetchChannelMessages,
  userCanReadChannelHistory,
  WEB_ROOT,
  SANDBOX_ROOT,
  ROOT,
  MAX_DOWNLOAD_BYTES,
  MAX_IMAGE_BYTES,
  normalizeImageMime,
  detectImageMimeType,
  MAX_CONTEXT_MESSAGES,
  DOCKER_IMAGE,
  DOCKER_MEMORY_LIMIT,
  DOCKER_CPU_LIMIT,
  ENABLE_DOCKER_ISOLATION,
  ALLOW_HOST_EXECUTION,
  TEXT_FILE_EXTENSIONS,
  IMAGE_FILE_EXTENSIONS,
  OWNER_USER_ID,
};
