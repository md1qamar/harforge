import type { RawHttpExchange } from '../types.js';
import {
  extractQueryPairs,
  normalizeHeaders,
  parseStructuredBody,
} from './common.js';

function decodeAnsiCEscapes(raw: string): string {
  return raw.replace(/\\([abfnrtv\\'"]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})/g, (full, esc: string) => {
    switch (esc) {
      case 'a':
        return '\x07';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'v':
        return '\v';
      case '\\':
        return '\\';
      case "'":
        return "'";
      case '"':
        return '"';
      default:
        if (esc.startsWith('x') || esc.startsWith('u')) {
          return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
        }
        return full;
    }
  });
}

/**
 * Splits a multi-command cURL script into individual tokenized shell commands,
 * honoring line continuations (`\` and `^`), single/double quotes, and `$'...'` literals.
 */
export function tokenizeCurlCommands(input: string): string[][] {
  const normalized = input
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .replace(/`\r?\n/g, ' ');

  const commands: string[][] = [];
  let tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | '$' | null = null;

  const flushToken = (): void => {
    if (hasToken || current.length > 0) {
      tokens.push(current);
      current = '';
      hasToken = false;
    }
  };

  const flushCommand = (): void => {
    flushToken();
    if (tokens.length > 0) {
      commands.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    const next = normalized[i + 1];

    if (quote === null) {
      if (ch === '#' && !hasToken && current.length === 0) {
        while (i < normalized.length && normalized[i] !== '\n') i++;
        continue;
      }
      if (ch === '\r') continue;
      if (ch === '\n' || ch === ';') {
        flushCommand();
        continue;
      }
      if (/\s/.test(ch)) {
        flushToken();
        continue;
      }
      if (ch === '$' && next === "'") {
        quote = '$';
        hasToken = true;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        hasToken = true;
        continue;
      }
      if (ch === '\\' && next !== undefined) {
        current += next;
        hasToken = true;
        i++;
        continue;
      }
      current += ch;
      hasToken = true;
    } else if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
    } else if (quote === '$') {
      if (ch === '\\' && next !== undefined) {
        if (next === 'x' && normalized.slice(i + 2, i + 4).match(/^[0-9a-fA-F]{2}$/)) {
          current += decodeAnsiCEscapes(normalized.slice(i, i + 4));
          i += 3;
        } else if (next === 'u' && normalized.slice(i + 2, i + 6).match(/^[0-9a-fA-F]{4}$/)) {
          current += decodeAnsiCEscapes(normalized.slice(i, i + 6));
          i += 5;
        } else {
          current += decodeAnsiCEscapes(`\\${next}`);
          i++;
        }
      } else if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
    } else if (quote === '"') {
      if (ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        current += next;
        i++;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    }
  }

  flushCommand();
  return commands;
}

const VALUE_FLAGS = new Set([
  '-X',
  '--request',
  '-H',
  '--header',
  '-b',
  '--cookie',
  '-d',
  '--data',
  '--data-raw',
  '--data-binary',
  '--data-ascii',
  '--data-urlencode',
  '--json',
  '-u',
  '--user',
  '-A',
  '--user-agent',
  '-e',
  '--referer',
  '--url',
  '-F',
  '--form',
]);

/**
 * Parses one or more `curl` shell invocations into normalized `RawHttpExchange` records.
 */
export function parseCurlContent(
  content: string,
  sourceName: string,
  startSequence = 0
): RawHttpExchange[] {
  const commandTokenLists = tokenizeCurlCommands(content);
  const exchanges: RawHttpExchange[] = [];

  for (const rawTokens of commandTokenLists) {
    if (rawTokens.length === 0) continue;
    const first = rawTokens[0]!;
    const startIdx = /^curl(?:\.exe)?$/i.test(first) ? 1 : 0;
    if (startIdx === 0 && !rawTokens.some((t) => /^https?:\/\//i.test(t) || t === '--url')) {
      continue;
    }

    let method: string | undefined;
    let forceGet = false;
    let url = '';
    const headerLines: Array<{ name: string; value: string }> = [];
    const dataChunks: string[] = [];
    let isJsonFlag = false;

    const tokens = rawTokens.slice(startIdx);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      let flag = tok;
      let inlineVal: string | undefined;

      if (tok.startsWith('--') && tok.includes('=')) {
        const eqIdx = tok.indexOf('=');
        flag = tok.slice(0, eqIdx);
        inlineVal = tok.slice(eqIdx + 1);
      }

      const consumeValue = (): string | undefined => {
        if (inlineVal !== undefined) return inlineVal;
        if (i + 1 < tokens.length) {
          i++;
          return tokens[i];
        }
        return undefined;
      };

      if (flag === '-X' || flag === '--request') {
        const v = consumeValue();
        if (v) method = v.toUpperCase();
      } else if (flag === '-G' || flag === '--get') {
        forceGet = true;
      } else if (flag === '-H' || flag === '--header') {
        const v = consumeValue();
        if (v) {
          const colon = v.indexOf(':');
          if (colon > 0) {
            headerLines.push({
              name: v.slice(0, colon),
              value: v.slice(colon + 1),
            });
          }
        }
      } else if (flag === '-b' || flag === '--cookie') {
        const v = consumeValue();
        if (v) headerLines.push({ name: 'cookie', value: v });
      } else if (flag === '-A' || flag === '--user-agent') {
        const v = consumeValue();
        if (v) headerLines.push({ name: 'user-agent', value: v });
      } else if (flag === '-e' || flag === '--referer') {
        const v = consumeValue();
        if (v) headerLines.push({ name: 'referer', value: v });
      } else if (flag === '-u' || flag === '--user') {
        const v = consumeValue();
        if (v) {
          headerLines.push({
            name: 'authorization',
            value: `Basic ${Buffer.from(v, 'utf8').toString('base64')}`,
          });
        }
      } else if (
        flag === '-d' ||
        flag === '--data' ||
        flag === '--data-raw' ||
        flag === '--data-binary' ||
        flag === '--data-ascii' ||
        flag === '--data-urlencode'
      ) {
        const v = consumeValue();
        if (v !== undefined) dataChunks.push(v);
      } else if (flag === '--json') {
        const v = consumeValue();
        if (v !== undefined) {
          dataChunks.push(v);
          isJsonFlag = true;
          headerLines.push({ name: 'content-type', value: 'application/json' });
          headerLines.push({ name: 'accept', value: 'application/json' });
        }
      } else if (flag === '--url') {
        const v = consumeValue();
        if (v) url = v;
      } else if (VALUE_FLAGS.has(flag)) {
        consumeValue();
      } else if (!tok.startsWith('-') && !url && /^https?:\/\//i.test(tok)) {
        url = tok;
      } else if (!tok.startsWith('-') && !url && tok.startsWith('/')) {
        url = `https://localhost${tok}`;
      }
    }

    if (!url) continue;

    const headers = normalizeHeaders(headerLines);
    const bodyText = dataChunks.length > 0 ? dataChunks.join('&') : undefined;

    let finalUrl = url;
    let finalBody = bodyText;
    if (forceGet && bodyText) {
      const sep = finalUrl.includes('?') ? '&' : '?';
      finalUrl = `${finalUrl}${sep}${bodyText}`;
      finalBody = undefined;
    }

    const resolvedMethod = forceGet
      ? 'GET'
      : method || (finalBody !== undefined || isJsonFlag ? 'POST' : 'GET');

    const contentType = headers['content-type'];
    const requestJson = parseStructuredBody(finalBody, contentType);

    const exchange: RawHttpExchange = {
      id: `curl-${startSequence + exchanges.length + 1}`,
      source: sourceName,
      sourceKind: 'curl',
      sequence: startSequence + exchanges.length,
      method: resolvedMethod,
      url: finalUrl,
      headers,
      query: extractQueryPairs(finalUrl),
      responseHeaders: {},
      rawByteLength: Buffer.byteLength(rawTokens.join(' '), 'utf8'),
    };

    if (finalBody !== undefined) exchange.requestBodyRaw = finalBody;
    if (contentType !== undefined) exchange.requestContentType = contentType;
    if (requestJson !== undefined) exchange.requestJson = requestJson;

    exchanges.push(exchange);
  }

  return exchanges;
}
