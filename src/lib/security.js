import fs from 'fs/promises';
import dns from 'dns/promises';
import net from 'net';
import ipaddr from 'ipaddr.js';
import path from 'path';
import { ALLOWED_DOWNLOAD_DOMAINS } from '../config/constants.js';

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
    // Fail closed when an address cannot be parsed.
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
    return {
      url: parsed,
      selectedAddress: hostname,
      selectedFamily: net.isIP(hostname),
    };
  }

  let addresses = [];
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new Error('Could not resolve hostname');
  }
  if (!addresses.length) {
    throw new Error('Could not resolve hostname');
  }
  if (addresses.some(record => isPrivateOrLocalIp(record.address))) {
    throw new Error('Resolved to blocked private/local IP address');
  }
  const selected = addresses.find(record => record.family === 4) || addresses[0];
  return {
    url: parsed,
    selectedAddress: selected.address,
    selectedFamily: selected.family,
  };
}

async function pathInsideRoot(rootPath, candidatePath) {
  const normalizedRoot = path.normalize(rootPath);
  const normalizedCandidate = path.normalize(candidatePath);
  
  // Resolve symlinks before containment check to prevent symlink escape
  const realRoot = await fs.realpath(normalizedRoot).catch(() => normalizedRoot);
  const realCandidate = await fs.realpath(normalizedCandidate).catch(() => normalizedCandidate);
  
  if (realCandidate === realRoot) return true;
  return realCandidate.startsWith(`${realRoot}${path.sep}`);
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

export {
  isIpAddress,
  ip4ToInt,
  inIpv4Range,
  isPrivateOrLocalIp,
  isBlockedHostname,
  isAllowedDomain,
  validateOutboundUrl,
  pathInsideRoot,
  resolvePathWithinRoot,
};
