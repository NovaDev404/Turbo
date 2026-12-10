import { Agent as UndiciAgent } from 'undici';
import { validateOutboundUrl, isPrivateOrLocalIp, isAllowedDomain } from './security.js';
import { REQUEST_TIMEOUT_MS, MAX_REDIRECTS } from '../config/constants.js';
import dns from 'dns/promises';
import net from 'net';

function createPinnedDispatcher(hostname, selectedAddress, selectedFamily) {
  const expectedHostname = String(hostname || '').toLowerCase();
  return new UndiciAgent({
    connect: {
      lookup: async (lookupHostname, _options, callback) => {
        const lowered = String(lookupHostname || '').toLowerCase();
        if (lowered !== expectedHostname) {
          callback(new Error(`Unexpected DNS lookup hostname: ${lookupHostname}`));
          return;
        }
        
        // Re-resolve DNS on each connection to catch TOCTOU attacks
        try {
          const addresses = await dns.lookup(lookupHostname, { all: true, verbatim: true });
          if (!addresses.length) {
            callback(new Error('DNS re-resolution failed: no addresses'));
            return;
          }
          if (addresses.some(record => isPrivateOrLocalIp(record.address))) {
            callback(new Error('DNS re-resolved to blocked private/local IP address'));
            return;
          }
          // Use the current resolved address (may differ from initial)
          const current = addresses.find(record => record.family === selectedFamily) || addresses[0];
          callback(null, current.address, current.family);
        } catch (error) {
          callback(error);
        }
      },
    },
  });
}

async function fetchUrlToBuffer(inputUrl, {
  maxBytes = Number(process.env.MAX_DOWNLOAD_BYTES || 50 * 1024 * 1024),
  timeoutMs = REQUEST_TIMEOUT_MS,
  headers = {},
  maxRedirects = MAX_REDIRECTS,
} = {}) {
  let current = await validateOutboundUrl(inputUrl);

  for (let redirectCount = 0; redirectCount <= maxRedirects; redirectCount += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const dispatcher = createPinnedDispatcher(current.url.hostname, current.selectedAddress, current.selectedFamily);
      const response = await fetch(current.url, {
        dispatcher,
        headers: {
          'User-Agent': 'TurboBot/1.0',
          ...headers,
        },
        signal: controller.signal,
        redirect: 'manual',
      });

      clearTimeout(timer);

      if (response.status >= 300 && response.status < 400 && response.headers.get('Location')) {
        const location = response.headers.get('Location');
        current = await validateOutboundUrl(new URL(location, current.url));
        continue;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const contentLength = response.headers.get('Content-Length');
      if (contentLength && Number(contentLength) > maxBytes) {
        throw new Error(`Response too large (${contentLength} bytes)`);
      }

      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > maxBytes) {
        throw new Error(`Response too large (${buffer.byteLength} bytes)`);
      }

      return {
        buffer: Buffer.from(buffer),
        contentType: response.headers.get('Content-Type'),
        finalUrl: current.url.href,
      };
    } catch (error) {
      clearTimeout(timer);
      if (error?.name === 'AbortError') {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      throw error;
    }
  }

  throw new Error(`Too many redirects (max ${maxRedirects})`);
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

export {
  createPinnedDispatcher,
  fetchUrlToBuffer,
  fetchJsonApi,
};
