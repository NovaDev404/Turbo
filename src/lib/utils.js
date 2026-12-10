import path from 'path';
import { TEXT_FILE_EXTENSIONS, IMAGE_FILE_EXTENSIONS, MAX_DOWNLOAD_BYTES } from '../config/constants.js';

function truncate(value, max = 12000) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function sanitizeFilename(filename) {
  const name = String(filename || '').trim();
  if (!name) return 'unnamed';
  // Remove directory traversal and dangerous characters
  const sanitized = name
    .replace(/[\/\\]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[\x00-\x1f\x7f]/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .slice(0, 255);
  return sanitized || 'unnamed';
}

function decodeBufferToText(buffer, contentType = '') {
  const type = String(contentType || '').toLowerCase();
  
  // Try UTF-8 first
  try {
    const text = buffer.toString('utf8');
    // Check for excessive replacement characters (indicates wrong encoding)
    const replacements = (text.match(/�/g) || []).length;
    if (replacements / Math.max(1, text.length) < 0.01) {
      return text;
    }
  } catch {
    // Fall through to other encodings
  }

  // Try Latin-1 as fallback
  try {
    return buffer.toString('latin1');
  } catch {
    return buffer.toString('utf8');
  }
}

function extractHtmlTitle(html) {
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return titleMatch ? titleMatch[1].trim() : '';
}

function stripHtmlToText(html) {
  // Remove script and style content
  let text = html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '');
  text = text.replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '');
  
  // Replace block elements with newlines
  text = text.replace(/<\/?(?:div|p|br|h[1-6]|li|tr|td|th)[^>]*>/gi, '\n');
  
  // Remove all other tags
  text = text.replace(/<[^>]+>/g, '');
  
  // Decode HTML entities
  text = text.replace(/&nbsp;/g, ' ');
  text = text.replace(/&amp;/g, '&');
  text = text.replace(/&lt;/g, '<');
  text = text.replace(/&gt;/g, '>');
  text = text.replace(/&quot;/g, '"');
  text = text.replace(/&#39;/g, "'");
  
  // Normalize whitespace
  text = text.replace(/\s+/g, ' ').trim();
  
  return text;
}

function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '***';
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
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
  const type = String(contentType || '').toLowerCase();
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

export {
  truncate,
  sanitizeFilename,
  decodeBufferToText,
  extractHtmlTitle,
  stripHtmlToText,
  maskApiKey,
  isTextContentType,
  isProbablyText,
  isImageAttachment,
  normalizeImageMime,
};
