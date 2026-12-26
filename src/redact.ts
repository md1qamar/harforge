import type { RedactionFinding, RedactionKind } from './types.js';

const SENSITIVE_HEADER_KEYS = new Map<string, RedactionKind>([
  ['authorization', 'bearer-token'],
  ['proxy-authorization', 'bearer-token'],
  ['cookie', 'cookie-session'],
  ['set-cookie', 'cookie-session'],
  ['x-api-key', 'api-key'],
  ['api-key', 'api-key'],
  ['x-auth-token', 'api-key'],
  ['x-access-token', 'api-key'],
  ['x-csrf-token', 'csrf-token'],
  ['x-xsrf-token', 'csrf-token'],
  ['csrf-token', 'csrf-token'],
]);

const SENSITIVE_PARAM_KEYS = new Set([
  'api_key',
  'apikey',
  'token',
  'access_token',
  'refresh_token',
  'id_token',
  'secret',
  'client_secret',
  'password',
  'passwd',
  'sig',
  'signature',
  'auth',
  'key',
]);

const SENSITIVE_BODY_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'client_secret',
  'api_key',
  'apikey',
  'access_token',
  'accesstoken',
  'refresh_token',
  'refreshtoken',
  'id_token',
  'idtoken',
  'private_key',
  'privatekey',
  'session_id',
  'sessionid',
  'session_token',
  'csrf_token',
  'csrftoken',
  'xsrf_token',
  'token',
]);

export interface JwtMetadata {
  claimKeys: string[];
}

/**
 * Decodes non-secret JWT header/payload claim keys without validating or storing the signature.
 */
export function decodeJwtMetadata(token: string): JwtMetadata | undefined {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return undefined;
  if (!parts[0] || !parts[1]) return undefined;
  try {
    const payloadRaw = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(payloadRaw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const claimKeys = Object.keys(parsed as Record<string, unknown>).slice(0, 12);
    return { claimKeys };
  } catch {
    return undefined;
  }
}

export function isJwtLike(value: string): boolean {
  const trimmed = value.trim();
  return /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(trimmed);
}

/**
 * Redacts credentials inside an HTTP header map and emits structured `RedactionFinding`s.
 */
export function redactHeaders(
  exchangeId: string,
  headers: Record<string, string>,
  findings: RedactionFinding[]
): Record<string, string> {
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    const matchKind = SENSITIVE_HEADER_KEYS.get(lower);

    if (!matchKind) {
      sanitized[key] = value;
      continue;
    }

    if (lower === 'authorization' || lower === 'proxy-authorization') {
      if (/^bearer\s+/i.test(value)) {
        const token = value.replace(/^bearer\s+/i, '').trim();
        const jwt = decodeJwtMetadata(token);
        if (jwt) {
          sanitized[key] = 'Bearer <REDACTED_JWT>';
          findings.push({
            exchangeId,
            location: 'jwt',
            key,
            kind: 'bearer-jwt',
            preview: `jwt(claims: ${jwt.claimKeys.join(', ') || 'none'})`,
          });
        } else {
          sanitized[key] = 'Bearer <REDACTED_TOKEN>';
          findings.push({
            exchangeId,
            location: 'header',
            key,
            kind: 'bearer-token',
            preview: `bearer(len=${token.length})`,
          });
        }
      } else if (/^basic\s+/i.test(value)) {
        sanitized[key] = 'Basic <REDACTED_BASIC>';
        findings.push({
          exchangeId,
          location: 'header',
          key,
          kind: 'basic-auth',
          preview: 'basic-auth(redacted)',
        });
      } else {
        sanitized[key] = '<REDACTED_AUTH>';
        findings.push({
          exchangeId,
          location: 'header',
          key,
          kind: 'bearer-token',
          preview: `auth(len=${value.length})`,
        });
      }
      continue;
    }

    if (lower === 'cookie' || lower === 'set-cookie') {
      const cookieNames = value
        .split(/\n|;/)
        .map((part) => part.trim().split('=')[0]?.trim())
        .filter((name): name is string => Boolean(name));
      const uniqueNames = [...new Set(cookieNames)].filter(
        (n) => !/^(?:path|domain|expires|max-age|secure|httponly|samesite)$/i.test(n)
      );
      sanitized[key] = uniqueNames.map((n) => `${n}=<REDACTED>`).join('; ') || '<REDACTED_COOKIE>';
      findings.push({
        exchangeId,
        location: 'cookie',
        key,
        kind: 'cookie-session',
        preview: `cookies(${uniqueNames.join(', ') || 'session'})`,
      });
      continue;
    }

    sanitized[key] = matchKind === 'csrf-token' ? '<REDACTED_CSRF>' : '<REDACTED_API_KEY>';
    findings.push({
      exchangeId,
      location: 'header',
      key,
      kind: matchKind,
      preview: `${matchKind}(len=${value.length})`,
    });
  }

  return sanitized;
}

/**
 * Redacts sensitive query string values while keeping keys intact.
 */
export function redactQueryMap(
  exchangeId: string,
  query: Record<string, string>,
  findings: RedactionFinding[]
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(query)) {
    if (SENSITIVE_PARAM_KEYS.has(key.toLowerCase()) || isJwtLike(value)) {
      sanitized[key] = '<REDACTED>';
      findings.push({
        exchangeId,
        location: 'query',
        key,
        kind: isJwtLike(value) ? 'bearer-jwt' : 'api-key',
        preview: `query:${key}(len=${value.length})`,
      });
    } else {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Recursively redacts sensitive credential fields inside JSON request/response payloads.
 */
export function redactJsonPayload(
  exchangeId: string,
  value: unknown,
  findings: RedactionFinding[],
  depth = 0
): unknown {
  if (depth > 16 || value === null || value === undefined) return value;

  if (typeof value === 'string') {
    if (isJwtLike(value)) {
      findings.push({
        exchangeId,
        location: 'body',
        key: '<jwt>',
        kind: 'bearer-jwt',
        preview: `jwt(len=${value.length})`,
      });
      return '<REDACTED_JWT>';
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactJsonPayload(exchangeId, item, findings, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (SENSITIVE_BODY_KEYS.has(lower) && typeof val === 'string' && val.length > 0) {
        const isCsrf = lower.includes('csrf') || lower.includes('xsrf');
        findings.push({
          exchangeId,
          location: 'body',
          key,
          kind: isCsrf ? 'csrf-token' : 'secret-field',
          preview: `${key}(len=${val.length})`,
        });
        out[key] = isCsrf ? '<REDACTED_CSRF>' : '<REDACTED_SECRET>';
      } else {
        out[key] = redactJsonPayload(exchangeId, val, findings, depth + 1);
      }
    }
    return out;
  }

  return value;
}
