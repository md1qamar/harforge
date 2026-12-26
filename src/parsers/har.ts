import type { RawHttpExchange } from '../types.js';
import {
  decodeBodyText,
  extractQueryPairs,
  normalizeHeaders,
  parseStructuredBody,
  type RawHeaderEntry,
} from './common.js';

interface HarPostData {
  mimeType?: string;
  text?: string;
  params?: RawHeaderEntry[];
}

interface HarRequest {
  method?: string;
  url?: string;
  headers?: RawHeaderEntry[];
  queryString?: RawHeaderEntry[];
  postData?: HarPostData;
}

interface HarResponse {
  status?: number;
  statusText?: string;
  headers?: RawHeaderEntry[];
  content?: {
    mimeType?: string;
    text?: string;
    encoding?: string;
    size?: number;
  };
}

interface HarEntry {
  startedDateTime?: string;
  time?: number;
  request?: HarRequest;
  response?: HarResponse;
}

interface HarDocument {
  log?: {
    entries?: HarEntry[];
  };
  entries?: HarEntry[];
}

/**
 * Checks whether a parsed JSON value looks like a HAR 1.2 archive document.
 */
export function isHarDocument(value: unknown): value is HarDocument {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (obj.log && typeof obj.log === 'object') {
    const log = obj.log as Record<string, unknown>;
    return Array.isArray(log.entries);
  }
  return Array.isArray(obj.entries);
}

/**
 * Parses a HAR 1.2 JSON string into normalized `RawHttpExchange` records.
 */
export function parseHarContent(
  content: string,
  sourceName: string,
  startSequence = 0
): RawHttpExchange[] {
  const parsed: unknown = JSON.parse(content);
  if (!isHarDocument(parsed)) {
    throw new Error(`Invalid HAR document in ${sourceName}: missing log.entries[]`);
  }

  const entries = parsed.log?.entries ?? parsed.entries ?? [];
  const exchanges: RawHttpExchange[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry?.request?.url) continue;

    const method = (entry.request.method || 'GET').toUpperCase();
    const url = entry.request.url;
    const headers = normalizeHeaders(entry.request.headers);
    const responseHeaders = normalizeHeaders(entry.response?.headers);

    const requestContentType =
      entry.request.postData?.mimeType || headers['content-type'];
    const requestBodyRaw = entry.request.postData?.text;
    const requestJson = parseStructuredBody(
      requestBodyRaw,
      requestContentType,
      entry.request.postData?.params
    );

    const responseContentType =
      entry.response?.content?.mimeType || responseHeaders['content-type'];
    const responseBodyRaw = decodeBodyText(
      entry.response?.content?.text,
      entry.response?.content?.encoding,
      responseContentType
    );
    const responseJson = parseStructuredBody(responseBodyRaw, responseContentType);

    const timestampMs = entry.startedDateTime
      ? Date.parse(entry.startedDateTime)
      : undefined;

    const rawByteLength = Buffer.byteLength(JSON.stringify(entry), 'utf8');

    const exchange: RawHttpExchange = {
      id: `har-${startSequence + exchanges.length + 1}`,
      source: sourceName,
      sourceKind: 'har',
      sequence: startSequence + exchanges.length,
      method,
      url,
      headers,
      query: extractQueryPairs(url, entry.request.queryString),
      responseHeaders,
      rawByteLength,
    };

    if (timestampMs !== undefined && !Number.isNaN(timestampMs)) {
      exchange.timestampMs = timestampMs;
    }
    if (requestBodyRaw !== undefined) {
      exchange.requestBodyRaw = requestBodyRaw;
    }
    if (requestContentType !== undefined) {
      exchange.requestContentType = requestContentType;
    }
    if (requestJson !== undefined) {
      exchange.requestJson = requestJson;
    }
    if (typeof entry.response?.status === 'number') {
      exchange.responseStatus = entry.response.status;
    }
    if (typeof entry.response?.statusText === 'string') {
      exchange.responseStatusText = entry.response.statusText;
    }
    if (responseBodyRaw !== undefined) {
      exchange.responseBodyRaw = responseBodyRaw;
    }
    if (responseContentType !== undefined) {
      exchange.responseContentType = responseContentType;
    }
    if (responseJson !== undefined) {
      exchange.responseJson = responseJson;
    }
    if (typeof entry.time === 'number' && Number.isFinite(entry.time)) {
      exchange.durationMs = Math.max(0, Math.round(entry.time));
    }

    exchanges.push(exchange);
  }

  return exchanges;
}
