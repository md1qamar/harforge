import type { RawHttpExchange } from '../types.js';
import {
  extractQueryPairs,
  normalizeHeaders,
  parseStructuredBody,
  type RawHeaderEntry,
} from './common.js';

interface TraceRecord {
  method?: string;
  url?: string;
  headers?: RawHeaderEntry[] | Record<string, string | string[] | undefined>;
  requestHeaders?: RawHeaderEntry[] | Record<string, string | string[] | undefined>;
  body?: unknown;
  requestBody?: unknown;
  status?: number;
  responseStatus?: number;
  statusText?: string;
  responseHeaders?: RawHeaderEntry[] | Record<string, string | string[] | undefined>;
  responseBody?: unknown;
  response?: {
    status?: number;
    statusText?: string;
    headers?: RawHeaderEntry[] | Record<string, string | string[] | undefined>;
    body?: unknown;
  };
  timestamp?: number | string;
  durationMs?: number;
}

function coerceBody(value: unknown, contentType?: string): { raw?: string; json?: unknown } {
  if (value === undefined || value === null) return {};
  if (typeof value === 'string') {
    const json = parseStructuredBody(value, contentType);
    const result: { raw?: string; json?: unknown } = { raw: value };
    if (json !== undefined) result.json = json;
    return result;
  }
  const raw = JSON.stringify(value);
  return { raw, json: value };
}

/**
 * Parses NDJSON/JSONL network trace logs or JSON arrays of HTTP trace records.
 */
export function parseNdjsonContent(
  content: string,
  sourceName: string,
  startSequence = 0
): RawHttpExchange[] {
  const trimmed = content.trim();
  if (!trimmed) return [];

  const records: TraceRecord[] = [];
  if (trimmed.startsWith('[')) {
    const arr: unknown = JSON.parse(trimmed);
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && typeof item === 'object') records.push(item as TraceRecord);
      }
    }
  } else {
    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const clean = line.trim();
      if (!clean) continue;
      const item: unknown = JSON.parse(clean);
      if (item && typeof item === 'object') {
        records.push(item as TraceRecord);
      }
    }
  }

  const exchanges: RawHttpExchange[] = [];
  for (const rec of records) {
    if (!rec.url || typeof rec.url !== 'string') continue;

    const method = (rec.method || 'GET').toUpperCase();
    const headers = normalizeHeaders(rec.requestHeaders ?? rec.headers);
    const responseHeaders = normalizeHeaders(
      rec.responseHeaders ?? rec.response?.headers
    );
    const reqCt = headers['content-type'];
    const resCt = responseHeaders['content-type'];

    const reqBody = coerceBody(rec.requestBody ?? rec.body, reqCt);
    const resBody = coerceBody(rec.responseBody ?? rec.response?.body, resCt);

    let timestampMs: number | undefined;
    if (typeof rec.timestamp === 'number' && Number.isFinite(rec.timestamp)) {
      timestampMs = rec.timestamp;
    } else if (typeof rec.timestamp === 'string') {
      const parsed = Date.parse(rec.timestamp);
      if (!Number.isNaN(parsed)) timestampMs = parsed;
    }

    const status = rec.responseStatus ?? rec.status ?? rec.response?.status;
    const statusText = rec.statusText ?? rec.response?.statusText;

    const exchange: RawHttpExchange = {
      id: `trace-${startSequence + exchanges.length + 1}`,
      source: sourceName,
      sourceKind: 'ndjson',
      sequence: startSequence + exchanges.length,
      method,
      url: rec.url,
      headers,
      query: extractQueryPairs(rec.url),
      responseHeaders,
      rawByteLength: Buffer.byteLength(JSON.stringify(rec), 'utf8'),
    };

    if (timestampMs !== undefined) exchange.timestampMs = timestampMs;
    if (reqBody.raw !== undefined) exchange.requestBodyRaw = reqBody.raw;
    if (reqCt !== undefined) exchange.requestContentType = reqCt;
    if (reqBody.json !== undefined) exchange.requestJson = reqBody.json;
    if (typeof status === 'number') exchange.responseStatus = status;
    if (typeof statusText === 'string') exchange.responseStatusText = statusText;
    if (resBody.raw !== undefined) exchange.responseBodyRaw = resBody.raw;
    if (resCt !== undefined) exchange.responseContentType = resCt;
    if (resBody.json !== undefined) exchange.responseJson = resBody.json;
    if (typeof rec.durationMs === 'number') exchange.durationMs = rec.durationMs;

    exchanges.push(exchange);
  }

  return exchanges;
}
