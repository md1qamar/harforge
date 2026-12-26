import type { StaticEndpointCandidate } from '../types.js';

interface JsToken {
  kind: 'ident' | 'string' | 'template' | 'number' | 'punct';
  value: string;
  line: number;
  templateParts?: Array<{ literal: string; expr?: string }>;
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const AXIOS_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'request']);

function tokenizeTemplateLiteral(
  src: string,
  startIdx: number,
  startLine: number
): { token: JsToken; endIdx: number; line: number } {
  const parts: Array<{ literal: string; expr?: string }> = [];
  let literal = '';
  let i = startIdx + 1;
  let line = startLine;

  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\n') line++;
    if (ch === '\\' && i + 1 < src.length) {
      literal += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      parts.push({ literal });
      break;
    }
    if (ch === '$' && src[i + 1] === '{') {
      i += 2;
      let depth = 1;
      let expr = '';
      while (i < src.length && depth > 0) {
        const inner = src[i]!;
        if (inner === '\n') line++;
        if (inner === '{') depth++;
        else if (inner === '}') depth--;
        if (depth > 0) expr += inner;
        i++;
      }
      parts.push({ literal, expr: expr.trim() });
      literal = '';
      continue;
    }
    literal += ch;
    i++;
  }

  const normalized = parts
    .map((p) => `${p.literal}${p.expr ? `{${sanitizeExprName(p.expr)}}` : ''}`)
    .join('');

  return {
    token: {
      kind: 'template',
      value: normalized,
      line: startLine,
      templateParts: parts,
    },
    endIdx: i,
    line,
  };
}

function sanitizeExprName(expr: string): string {
  const cleaned = expr.replace(/^.*\./, '').replace(/[^A-Za-z0-9_]/g, '');
  if (!cleaned) return 'param';
  return cleaned;
}

/**
 * Tokenizes JS/TS source code while skipping comments and preserving string/template literals.
 */
export function tokenizeJsSource(src: string): JsToken[] {
  const tokens: JsToken[] = [];
  let line = 1;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = src[i + 1];

    if (ch === '\n') {
      line++;
      continue;
    }
    if (/\s/.test(ch)) continue;

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      line++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i++;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      let val = '';
      i++;
      while (i < src.length) {
        const inner = src[i]!;
        if (inner === '\n') line++;
        if (inner === '\\' && i + 1 < src.length) {
          val += src[i + 1];
          i += 2;
          continue;
        }
        if (inner === quote) break;
        val += inner;
        i++;
      }
      tokens.push({ kind: 'string', value: val, line: startLine });
      continue;
    }

    if (ch === '`') {
      const res = tokenizeTemplateLiteral(src, i, line);
      tokens.push(res.token);
      i = res.endIdx;
      line = res.line;
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let ident = ch;
      while (i + 1 < src.length && /[A-Za-z0-9_$]/.test(src[i + 1]!)) {
        i++;
        ident += src[i];
      }
      tokens.push({ kind: 'ident', value: ident, line });
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let num = ch;
      while (i + 1 < src.length && /[0-9.]/.test(src[i + 1]!)) {
        i++;
        num += src[i];
      }
      tokens.push({ kind: 'number', value: num, line });
      continue;
    }

    tokens.push({ kind: 'punct', value: ch, line });
  }

  return tokens;
}

function findMatchingParen(tokens: JsToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.value === '(') depth++;
    else if (t.kind === 'punct' && t.value === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function splitTopLevelArgs(tokens: JsToken[]): JsToken[][] {
  const args: JsToken[][] = [];
  let current: JsToken[] = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (const tok of tokens) {
    if (tok.kind === 'punct') {
      if (tok.value === '(') parenDepth++;
      else if (tok.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === '{') braceDepth++;
      else if (tok.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === '[') bracketDepth++;
      else if (tok.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (tok.value === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        args.push(current);
        current = [];
        continue;
      }
    }
    current.push(tok);
  }
  if (current.length > 0) args.push(current);
  return args;
}

function resolveUrlExpression(
  exprTokens: JsToken[],
  stringConsts: Map<string, string>
): string | undefined {
  if (exprTokens.length === 0) return undefined;

  if (exprTokens.length === 1) {
    const t = exprTokens[0]!;
    if (t.kind === 'string') return t.value;
    if (t.kind === 'template' && t.templateParts) {
      return t.templateParts
        .map((part) => {
          if (!part.expr) return part.literal;
          const constVal = stringConsts.get(part.expr);
          if (constVal !== undefined) return `${part.literal}${constVal}`;
          return `${part.literal}{${sanitizeExprName(part.expr)}}`;
        })
        .join('');
    }
    if (t.kind === 'ident') {
      return stringConsts.get(t.value);
    }
    return undefined;
  }

  // Handle simple concatenation: BASE + '/users/' + id
  if (exprTokens.some((t) => t.kind === 'punct' && t.value === '+')) {
    const segments: string[] = [];
    for (let i = 0; i < exprTokens.length; i++) {
      const t = exprTokens[i]!;
      if (t.kind === 'punct' && t.value === '+') continue;
      if (t.kind === 'string' || t.kind === 'template') {
        segments.push(t.value);
      } else if (t.kind === 'ident') {
        const mapped = stringConsts.get(t.value);
        segments.push(mapped ?? `{${sanitizeExprName(t.value)}}`);
      }
    }
    const joined = segments.join('');
    return joined.length > 0 ? joined : undefined;
  }

  return undefined;
}

function extractObjectPropertyString(tokens: JsToken[], propName: string): string | undefined {
  for (let i = 0; i < tokens.length - 2; i++) {
    const keyTok = tokens[i]!;
    const colonTok = tokens[i + 1]!;
    const valTok = tokens[i + 2]!;
    const keyMatches =
      (keyTok.kind === 'ident' || keyTok.kind === 'string') &&
      keyTok.value.toLowerCase() === propName.toLowerCase();
    if (keyMatches && colonTok.kind === 'punct' && colonTok.value === ':') {
      if (valTok.kind === 'string' || valTok.kind === 'template') {
        return valTok.value;
      }
    }
  }
  return undefined;
}

function splitUrlOriginAndPath(urlPattern: string): { origin?: string; pathPattern: string } {
  const cleaned = urlPattern.replace(/\?.*$/, '');
  const match = cleaned.match(/^(https?:\/\/[^/]+)(\/.*)?$/i);
  if (match) {
    const origin = match[1];
    const pathPattern = match[2] && match[2].length > 0 ? match[2] : '/';
    return origin ? { origin, pathPattern } : { pathPattern };
  }
  const normalizedPath = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  return { pathPattern: normalizedPath };
}

function looksLikeApiUrl(urlPattern: string): boolean {
  if (/^https?:\/\//i.test(urlPattern)) return true;
  if (
    /^\/(?:api|v\d+|graphql|rest|rpc|oauth|auth|users|orders|projects|items|webhooks)\b/i.test(
      urlPattern
    )
  ) {
    return true;
  }
  return urlPattern.startsWith('/') && !/\.(?:png|jpe?g|svg|css|woff2?|ico|html?)$/i.test(urlPattern);
}

/**
 * Extracts static HTTP/GraphQL endpoint candidates from JS/TS source or frontend bundles.
 */
export function extractBundleEndpoints(
  content: string,
  sourceFile: string
): StaticEndpointCandidate[] {
  const tokens = tokenizeJsSource(content);
  const stringConsts = new Map<string, string>();

  // First pass: capture simple constant base URLs (`const API_BASE = 'https://...'`).
  for (let i = 0; i < tokens.length - 3; i++) {
    const kw = tokens[i]!;
    const nameTok = tokens[i + 1]!;
    const eqTok = tokens[i + 2]!;
    const valTok = tokens[i + 3]!;
    if (
      kw.kind === 'ident' &&
      (kw.value === 'const' || kw.value === 'let' || kw.value === 'var') &&
      nameTok.kind === 'ident' &&
      eqTok.kind === 'punct' &&
      eqTok.value === '=' &&
      valTok.kind === 'string' &&
      (/^https?:\/\//i.test(valTok.value) || valTok.value.startsWith('/api'))
    ) {
      stringConsts.set(nameTok.value, valTok.value.replace(/\/+$/, ''));
    }
    if (
      (kw.kind === 'ident' || kw.kind === 'string') &&
      (kw.value === 'baseURL' || kw.value === 'baseUrl' || kw.value === 'API_BASE') &&
      nameTok.kind === 'punct' &&
      nameTok.value === ':' &&
      eqTok.kind === 'string'
    ) {
      stringConsts.set('baseURL', eqTok.value.replace(/\/+$/, ''));
    }
  }

  const candidates: StaticEndpointCandidate[] = [];
  const dedup = new Set<string>();

  const pushCandidate = (candidate: StaticEndpointCandidate): void => {
    const key = `${candidate.method}:${candidate.pathPattern}:${candidate.graphqlOperation ?? ''}`;
    if (dedup.has(key)) return;
    dedup.add(key);
    candidates.push(candidate);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];

    // Pattern 1: fetch(url, opts?)
    if (tok.kind === 'ident' && tok.value === 'fetch' && next?.kind === 'punct' && next.value === '(') {
      const closeIdx = findMatchingParen(tokens, i + 1);
      const args = splitTopLevelArgs(tokens.slice(i + 2, closeIdx));
      if (args.length >= 1) {
        const urlPattern = resolveUrlExpression(args[0]!, stringConsts);
        if (urlPattern && looksLikeApiUrl(urlPattern)) {
          const optsTokens = args[1] ?? [];
          const rawMethod = extractObjectPropertyString(optsTokens, 'method');
          const method =
            rawMethod && HTTP_METHODS.has(rawMethod.toUpperCase())
              ? rawMethod.toUpperCase()
              : 'GET';
          const { origin, pathPattern } = splitUrlOriginAndPath(urlPattern);
          const candidate: StaticEndpointCandidate = {
            sourceFile,
            line: tok.line,
            method,
            urlPattern,
            pathPattern,
            callKind: pathPattern.includes('graphql') ? 'graphql' : 'fetch',
            confidence: 'high',
          };
          if (origin) candidate.origin = origin;
          pushCandidate(candidate);
        }
      }
      continue;
    }

    // Pattern 2: axios.get/post(...) or client.get/post(...)
    if (
      tok.kind === 'ident' &&
      next?.kind === 'punct' &&
      next.value === '.' &&
      i + 3 < tokens.length &&
      tokens[i + 2]!.kind === 'ident' &&
      tokens[i + 3]!.kind === 'punct' &&
      tokens[i + 3]!.value === '('
    ) {
      const caller = tok.value;
      const member = tokens[i + 2]!.value;
      if (AXIOS_METHODS.has(member)) {
        const closeIdx = findMatchingParen(tokens, i + 3);
        const args = splitTopLevelArgs(tokens.slice(i + 4, closeIdx));

        if (member === 'request' && args.length >= 1) {
          const configUrl = extractObjectPropertyString(args[0]!, 'url');
          const configMethod = extractObjectPropertyString(args[0]!, 'method') ?? 'GET';
          if (configUrl && looksLikeApiUrl(configUrl)) {
            const fullUrl =
              !configUrl.startsWith('http') && stringConsts.has('baseURL')
                ? `${stringConsts.get('baseURL')}${configUrl.startsWith('/') ? '' : '/'}${configUrl}`
                : configUrl;
            const { origin, pathPattern } = splitUrlOriginAndPath(fullUrl);
            const candidate: StaticEndpointCandidate = {
              sourceFile,
              line: tok.line,
              method: configMethod.toUpperCase(),
              urlPattern: fullUrl,
              pathPattern,
              callKind: 'axios',
              confidence: 'high',
            };
            if (origin) candidate.origin = origin;
            pushCandidate(candidate);
          }
        } else if (args.length >= 1) {
          const rawUrl = resolveUrlExpression(args[0]!, stringConsts);
          if (rawUrl && looksLikeApiUrl(rawUrl)) {
            const fullUrl =
              !rawUrl.startsWith('http') && stringConsts.has('baseURL')
                ? `${stringConsts.get('baseURL')}${rawUrl.startsWith('/') ? '' : '/'}${rawUrl}`
                : rawUrl;
            const { origin, pathPattern } = splitUrlOriginAndPath(fullUrl);
            const isAxiosLike = /axios|api|client|http|sdk/i.test(caller);
            const candidate: StaticEndpointCandidate = {
              sourceFile,
              line: tok.line,
              method: member.toUpperCase(),
              urlPattern: fullUrl,
              pathPattern,
              callKind: 'axios',
              confidence: isAxiosLike ? 'high' : 'medium',
            };
            if (origin) candidate.origin = origin;
            pushCandidate(candidate);
          }
        }
      }

      // Pattern 3: xhr.open('POST', '/api/...')
      if (member === 'open') {
        const closeIdx = findMatchingParen(tokens, i + 3);
        const args = splitTopLevelArgs(tokens.slice(i + 4, closeIdx));
        if (args.length >= 2) {
          const rawMethod = resolveUrlExpression(args[0]!, stringConsts);
          const rawUrl = resolveUrlExpression(args[1]!, stringConsts);
          if (
            rawMethod &&
            HTTP_METHODS.has(rawMethod.toUpperCase()) &&
            rawUrl &&
            looksLikeApiUrl(rawUrl)
          ) {
            const { origin, pathPattern } = splitUrlOriginAndPath(rawUrl);
            const candidate: StaticEndpointCandidate = {
              sourceFile,
              line: tok.line,
              method: rawMethod.toUpperCase(),
              urlPattern: rawUrl,
              pathPattern,
              callKind: 'xhr',
              confidence: 'high',
            };
            if (origin) candidate.origin = origin;
            pushCandidate(candidate);
          }
        }
      }
    }

    // Pattern 4: axios({ method: 'POST', url: '...' })
    if (tok.kind === 'ident' && tok.value === 'axios' && next?.kind === 'punct' && next.value === '(') {
      const closeIdx = findMatchingParen(tokens, i + 1);
      const args = splitTopLevelArgs(tokens.slice(i + 2, closeIdx));
      if (args.length >= 1) {
        const configUrl = extractObjectPropertyString(args[0]!, 'url');
        const configMethod = extractObjectPropertyString(args[0]!, 'method') ?? 'GET';
        if (configUrl && looksLikeApiUrl(configUrl)) {
          const { origin, pathPattern } = splitUrlOriginAndPath(configUrl);
          const candidate: StaticEndpointCandidate = {
            sourceFile,
            line: tok.line,
            method: configMethod.toUpperCase(),
            urlPattern: configUrl,
            pathPattern,
            callKind: 'axios',
            confidence: 'high',
          };
          if (origin) candidate.origin = origin;
          pushCandidate(candidate);
        }
      }
    }

    // Pattern 5: Embedded GraphQL query/mutation operations in strings or templates
    if (tok.kind === 'string' || tok.kind === 'template') {
      const gqlMatch = tok.value.match(/\b(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)\s*[({]/);
      if (gqlMatch) {
        const opName = gqlMatch[2]!;
        pushCandidate({
          sourceFile,
          line: tok.line,
          method: 'POST',
          urlPattern: '/graphql',
          pathPattern: '/graphql',
          callKind: 'graphql',
          graphqlOperation: opName,
          confidence: 'medium',
        });
      }
    }
  }

  return candidates;
}
