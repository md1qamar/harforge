import type { NameValuePair } from '../types.js';

export interface RawHeaderEntry {
  name?: string;
  value?: string;
}

/**
 * Normalizes HAR header arrays or plain objects into a lowercase-keyed header map.
 * Multiple `set-cookie` headers are preserved newline-delimited; other duplicates join with `, `.
 */
export function normalizeHeaders(
  input: RawHeaderEntry[] | Record<string, string | string[] | undefined> | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!input) return result;

  const pushHeader = (rawName: string, rawValue: string): void => {
    const key = rawName.trim().toLowerCase();
    if (!key || key.startsWith(':')) return;
    const val = rawValue.trim();
    const existing = result[key];
    if (existing === undefined) {
      result[key] = val;
    } else if (key === 'set-cookie') {
      result[key] = `${existing}\n${val}`;
    } else if (key === 'cookie') {
      result[key] = `${existing}; ${val}`;
    } else {
      result[key] = `${existing}, ${val}`;
    }
  };

  if (Array.isArray(input)) {
    for (const item of input) {
      if (item && typeof item.name === 'string' && typeof item.value === 'string') {
        pushHeader(item.name, item.value);
      }
    }
    return result;
  }

  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      pushHeader(key, value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') {
          pushHeader(key, item);
        }
      }
    }
  }
  return result;
}

/**
 * Extracts query string name/value pairs from a URL and optional explicit HAR query entries.
 */
export function extractQueryPairs(
  rawUrl: string,
  explicitPairs?: RawHeaderEntry[]
): NameValuePair[] {
  const pairs: NameValuePair[] = [];
  const seen = new Set<string>();

  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    for (const [name, value] of parsed.searchParams.entries()) {
      const sig = `${name}\0${value}`;
      if (!seen.has(sig)) {
        seen.add(sig);
        pairs.push({ name, value });
      }
    }
  } catch {
    // Ignore malformed URL query extraction; fallback to explicit pairs.
  }

  if (Array.isArray(explicitPairs)) {
    for (const entry of explicitPairs) {
      if (typeof entry.name === 'string') {
        const value = typeof entry.value === 'string' ? entry.value : '';
        const sig = `${entry.name}\0${value}`;
        if (!seen.has(sig)) {
          seen.add(sig);
          pairs.push({ name: entry.name, value });
        }
      }
    }
  }

  return pairs;
}

/**
 * Decodes HAR response content (handling optional base64 encoding) when textual.
 */
export function decodeBodyText(
  text: string | undefined,
  encoding?: string,
  mimeType?: string
): string | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  const normalizedMime = (mimeType || '').toLowerCase();
  const isBinaryMime =
    normalizedMime.startsWith('image/') ||
    normalizedMime.startsWith('font/') ||
    normalizedMime.startsWith('audio/') ||
    normalizedMime.startsWith('video/') ||
    normalizedMime === 'application/octet-stream' ||
    normalizedMime === 'application/wasm';

  if (isBinaryMime) return undefined;

  if (encoding === 'base64') {
    try {
      const buf = Buffer.from(text, 'base64');
      const decoded = buf.toString('utf8');
      if (decoded.includes('\uFFFD') && !normalizedMime.includes('json') && !normalizedMime.includes('text')) {
        return undefined;
      }
      return decoded;
    } catch {
      return undefined;
    }
  }

  return text;
}

/**
 * Parses a raw request/response body into structured JSON (or form object) when applicable.
 */
export function parseStructuredBody(
  rawText: string | undefined,
  contentType?: string,
  formParams?: RawHeaderEntry[]
): unknown {
  if (Array.isArray(formParams) && formParams.length > 0 && (!rawText || rawText.trim().length === 0)) {
    const obj: Record<string, string> = {};
    for (const param of formParams) {
      if (typeof param.name === 'string' && param.name.length > 0) {
        obj[param.name] = typeof param.value === 'string' ? param.value : '';
      }
    }
    return Object.keys(obj).length > 0 ? obj : undefined;
  }

  if (!rawText) return undefined;
  const trimmed = rawText.trim();
  if (!trimmed) return undefined;

  const mime = (contentType || '').toLowerCase();
  const looksJson =
    mime.includes('json') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[');

  if (looksJson) {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      // Fall through if payload is truncated or invalid JSON.
    }
  }

  if (mime.includes('application/x-www-form-urlencoded')) {
    const params = new URLSearchParams(trimmed);
    const obj: Record<string, string> = {};
    for (const [k, v] of params.entries()) {
      obj[k] = v;
    }
    return Object.keys(obj).length > 0 ? obj : undefined;
  }

  return undefined;
}
