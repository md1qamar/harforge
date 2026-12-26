import crypto from 'node:crypto';
import { extractSignificantHeaders, filterTraffic } from './filter.js';
import {
  decodeJwtMetadata,
  redactHeaders,
  redactJsonPayload,
  redactQueryMap,
} from './redact.js';
import { annotateStringEnums, inferTypeNode, mergeTypeNodes } from './schema.js';
import type {
  ApiModel,
  AuthSchemeSpec,
  BundleCoverage,
  CompressionStats,
  EndpointResponseSpec,
  EndpointSpec,
  FlowDependencyEdge,
  PaginationSpec,
  PathParameterSpec,
  PathParamKind,
  QueryParameterSpec,
  RateLimitObservation,
  RawHttpExchange,
  RedactionFinding,
  ReplayFixture,
  StaticEndpointCandidate,
  TypeNode,
} from './types.js';

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const INT_RE = /^\d+$/;
const HEX_RE = /^[0-9a-f]{12,}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PREFIXED_ID_RE = /^(?:usr|user|ord|order|cust|proj|org|run|inv|tok|item|doc|acct|pay|sub|evt|msg|job|task)_[A-Za-z0-9]{4,}$/i;

const STATIC_API_SEGMENTS = new Set([
  'api',
  'rest',
  'rpc',
  'graphql',
  'gql',
  'oauth',
  'oauth2',
  'auth',
  'login',
  'logout',
  'register',
  'signup',
  'refresh',
  'token',
  'tokens',
  'csrf',
  'me',
  'profile',
  'settings',
  'health',
  'healthz',
  'readyz',
  'status',
  'search',
  'export',
  'import',
  'webhook',
  'webhooks',
  'users',
  'orders',
  'items',
  'products',
  'projects',
  'orgs',
  'organizations',
  'accounts',
  'sessions',
  'invoices',
  'payments',
  'reports',
  'runs',
  'tasks',
  'jobs',
]);

function classifyDynamicSegment(seg: string): PathParamKind | undefined {
  if (UUID_SEG_RE.test(seg)) return 'uuid';
  if (OBJECT_ID_RE.test(seg)) return 'objectId';
  if (ULID_RE.test(seg)) return 'ulid';
  if (INT_RE.test(seg)) return 'integer';
  if (ISO_DATE_RE.test(seg)) return 'date';
  if (PREFIXED_ID_RE.test(seg)) return 'prefixedId';
  if (HEX_RE.test(seg)) return 'hex';
  return undefined;
}

function isFixedKeywordSegment(seg: string): boolean {
  const lower = seg.toLowerCase();
  if (/^v\d+(?:\.\d+)?$/i.test(lower)) return true;
  return STATIC_API_SEGMENTS.has(lower);
}

function singularizeNoun(noun: string): string {
  const clean = noun.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  if (!clean) return 'item';
  if (clean.endsWith('ies') && clean.length > 4) return `${clean.slice(0, -3)}y`;
  if (clean.endsWith('ses') || clean.endsWith('xes') || clean.endsWith('ches')) {
    return clean.slice(0, -2);
  }
  if (clean.endsWith('s') && !clean.endsWith('ss') && clean.length > 2) {
    return clean.slice(0, -1);
  }
  return clean;
}

function toCamelCase(input: string): string {
  const parts = input.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 0) return 'callEndpoint';
  const joined = parts
    .map((p, idx) =>
      idx === 0
        ? p.charAt(0).toLowerCase() + p.slice(1)
        : p.charAt(0).toUpperCase() + p.slice(1)
    )
    .join('');
  return /^[0-9]/.test(joined) ? `op${joined}` : joined;
}

function toPascalCase(input: string): string {
  const camel = toCamelCase(input);
  return camel.charAt(0).toUpperCase() + camel.slice(1);
}

interface ParsedUrlParts {
  baseUrl: string;
  segments: string[];
}

function parseUrlParts(rawUrl: string): ParsedUrlParts {
  const u = new URL(rawUrl);
  const segments = u.pathname
    .split('/')
    .map((s) => decodeURIComponent(s))
    .filter((s) => s.length > 0);
  return {
    baseUrl: u.origin,
    segments,
  };
}

interface GraphQlInfo {
  operationType: 'query' | 'mutation' | 'subscription';
  operationName: string;
}

function extractGraphQlInfo(exchange: RawHttpExchange, pathname: string): GraphQlInfo | undefined {
  if (exchange.method !== 'POST') return undefined;
  const isGqlPath = /\/(?:graphql|gql)\/?$/i.test(pathname);
  if (!exchange.requestJson || typeof exchange.requestJson !== 'object' || Array.isArray(exchange.requestJson)) {
    return undefined;
  }
  const body = exchange.requestJson as Record<string, unknown>;
  const queryStr = typeof body.query === 'string' ? body.query : undefined;
  const explicitName = typeof body.operationName === 'string' ? body.operationName.trim() : undefined;

  if (!isGqlPath && !queryStr) return undefined;

  if (queryStr) {
    const match = queryStr.match(/\b(query|mutation|subscription)\s*([A-Za-z_][A-Za-z0-9_]*)?/);
    const opType = (match?.[1] as 'query' | 'mutation' | 'subscription' | undefined) ?? 'query';
    const opName = explicitName || match?.[2] || 'AnonymousOperation';
    return { operationType: opType, operationName: opName };
  }

  if (explicitName) {
    return { operationType: 'query', operationName: explicitName };
  }
  return undefined;
}

interface PathClusterEntry {
  exchange: RawHttpExchange;
  baseUrl: string;
  segments: string[];
  graphql?: GraphQlInfo;
}

interface ClusteredRoute {
  key: string;
  baseUrl: string;
  httpMethod: string;
  pathTemplate: string;
  pathParams: PathParameterSpec[];
  graphql?: GraphQlInfo;
  entries: PathClusterEntry[];
}

function clusterEntries(entries: PathClusterEntry[]): ClusteredRoute[] {
  // First pass: mark unmistakably dynamic segments (UUID, int, ObjectId, etc.)
  const preTemplated = entries.map((entry) => {
    const segKinds: Array<PathParamKind | undefined> = entry.segments.map((seg) =>
      classifyDynamicSegment(seg)
    );
    return { entry, segKinds };
  });

  // Second pass: across entries sharing (baseUrl, segmentCount, non-dynamic positions),
  // collapse high-cardinality string slug positions when surrounding segments match.
  const byArity = new Map<string, typeof preTemplated>();
  for (const item of preTemplated) {
    if (item.entry.graphql) continue;
    const arityKey = `${item.entry.baseUrl}|${item.entry.segments.length}`;
    const list = byArity.get(arityKey) ?? [];
    list.push(item);
    byArity.set(arityKey, list);
  }

  for (const group of byArity.values()) {
    if (group.length < 2) continue;
    const len = group[0]!.entry.segments.length;
    for (let pos = 0; pos < len; pos++) {
      // Group by every other segment pattern
      const byContext = new Map<string, typeof group>();
      for (const item of group) {
        const ctxKey = item.entry.segments
          .map((s, idx) => (idx === pos ? '*' : item.segKinds[idx] ? `{${item.segKinds[idx]}}` : s))
          .join('/');
        const list = byContext.get(ctxKey) ?? [];
        list.push(item);
        byContext.set(ctxKey, list);
      }

      for (const siblings of byContext.values()) {
        if (siblings.length < 2) continue;
        const distinctValues = new Set(siblings.map((s) => s.entry.segments[pos]!));
        const hasAnyDynamic = siblings.some((s) => s.segKinds[pos] !== undefined);
        const allFixed = siblings.every((s) => isFixedKeywordSegment(s.entry.segments[pos]!));
        if (hasAnyDynamic) {
          for (const sib of siblings) {
            if (!sib.segKinds[pos]) sib.segKinds[pos] = 'string';
          }
        } else if (!allFixed && distinctValues.size >= 3) {
          for (const sib of siblings) {
            sib.segKinds[pos] = 'string';
          }
        }
      }
    }
  }

  // Third pass: materialize clustered route groups
  const routeMap = new Map<
    string,
    {
      baseUrl: string;
      httpMethod: string;
      templateSegments: string[];
      paramMeta: Array<{ pos: number; name: string; kind: PathParamKind; examples: Set<string> }>;
      graphql?: GraphQlInfo;
      entries: PathClusterEntry[];
    }
  >();

  for (const item of preTemplated) {
    const { entry, segKinds } = item;
    if (entry.graphql) {
      const pathTemplate = `/${entry.segments.join('/')}`;
      const key = `${entry.baseUrl}|POST|${pathTemplate}|gql:${entry.graphql.operationName}`;
      const existing = routeMap.get(key);
      if (existing) {
        existing.entries.push(entry);
      } else {
        routeMap.set(key, {
          baseUrl: entry.baseUrl,
          httpMethod: 'POST',
          templateSegments: entry.segments,
          paramMeta: [],
          graphql: entry.graphql,
          entries: [entry],
        });
      }
      continue;
    }

    const usedNames = new Set<string>();
    const templateSegments: string[] = [];
    const paramMeta: Array<{ pos: number; name: string; kind: PathParamKind; examples: Set<string> }> = [];

    for (let i = 0; i < entry.segments.length; i++) {
      const seg = entry.segments[i]!;
      const kind = segKinds[i];
      if (!kind) {
        templateSegments.push(seg);
        continue;
      }

      let baseName = 'id';
      if (i > 0 && !segKinds[i - 1]) {
        const noun = singularizeNoun(entry.segments[i - 1]!);
        baseName = `${noun}Id`;
      }
      let paramName = baseName;
      let suffix = 2;
      while (usedNames.has(paramName)) {
        paramName = `${baseName}${suffix++}`;
      }
      usedNames.add(paramName);

      templateSegments.push(`{${paramName}}`);
      paramMeta.push({
        pos: i,
        name: paramName,
        kind,
        examples: new Set([seg]),
      });
    }

    const pathTemplate = templateSegments.length > 0 ? `/${templateSegments.join('/')}` : '/';
    const key = `${entry.baseUrl}|${entry.exchange.method}|${pathTemplate}`;
    const existing = routeMap.get(key);
    if (existing) {
      existing.entries.push(entry);
      for (let p = 0; p < paramMeta.length; p++) {
        const val = entry.segments[paramMeta[p]!.pos];
        if (val) existing.paramMeta[p]?.examples.add(val);
      }
    } else {
      routeMap.set(key, {
        baseUrl: entry.baseUrl,
        httpMethod: entry.exchange.method,
        templateSegments,
        paramMeta,
        entries: [entry],
      });
    }
  }

  return [...routeMap.entries()].map(([key, route]) => {
    const out: ClusteredRoute = {
      key,
      baseUrl: route.baseUrl,
      httpMethod: route.httpMethod,
      pathTemplate:
        route.templateSegments.length > 0 ? `/${route.templateSegments.join('/')}` : '/',
      pathParams: route.paramMeta.map((p) => ({
        name: p.name,
        inferredType: p.kind,
        examples: [...p.examples].slice(0, 5),
      })),
      entries: route.entries,
    };
    if (route.graphql) out.graphql = route.graphql;
    return out;
  });
}

function buildMethodName(route: ClusteredRoute, usedNames: Set<string>): string {
  if (route.graphql) {
    const base = `graphql${toPascalCase(route.graphql.operationName)}`;
    let name = base;
    let i = 2;
    while (usedNames.has(name)) name = `${base}${i++}`;
    usedNames.add(name);
    return name;
  }

  const method = route.httpMethod.toLowerCase();
  const segments = route.pathTemplate
    .split('/')
    .filter(Boolean)
    .filter((s) => !/^v\d+$/i.test(s) && s.toLowerCase() !== 'api');

  const parts: string[] = [];
  const endsWithParam = segments.length > 0 && segments[segments.length - 1]!.startsWith('{');

  if (method === 'get') {
    parts.push(endsWithParam ? 'get' : 'list');
  } else if (method === 'post') {
    parts.push('create');
  } else if (method === 'put' || method === 'patch') {
    parts.push('update');
  } else if (method === 'delete') {
    parts.push('delete');
  } else {
    parts.push(method);
  }

  const staticParts = segments.filter((s) => !s.startsWith('{'));
  if (staticParts.length === 0) {
    parts.push('root');
  } else if (
    method === 'post' &&
    staticParts.length === 1 &&
    /^(?:login|logout|refresh|search|checkout|verify|webhook)$/i.test(staticParts[0]!)
  ) {
    parts.length = 0;
    parts.push(staticParts[0]!);
  } else {
    for (const sp of staticParts) {
      parts.push(sp);
    }
    if (endsWithParam && segments.length >= 2) {
      const paramName = segments[segments.length - 1]!.slice(1, -1);
      if (paramName !== 'id') {
        parts.push('by', paramName);
      } else {
        parts.push('byId');
      }
    }
  }

  const base = toCamelCase(parts.join('_'));
  let finalName = base;
  let counter = 2;
  while (usedNames.has(finalName)) {
    finalName = `${base}${counter++}`;
  }
  usedNames.add(finalName);
  return finalName;
}

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

function extractProducedTokens(
  exchange: RawHttpExchange
): Array<{ hash: string; tokenKind: 'bearer' | 'csrf' | 'cookie' | 'api-key'; location: string }> {
  const produced: Array<{
    hash: string;
    tokenKind: 'bearer' | 'csrf' | 'cookie' | 'api-key';
    location: string;
  }> = [];

  const setCookie = exchange.responseHeaders['set-cookie'];
  if (setCookie) {
    for (const line of setCookie.split(/\n/)) {
      const firstPair = line.split(';')[0]?.trim();
      if (!firstPair) continue;
      const eq = firstPair.indexOf('=');
      if (eq <= 0) continue;
      const cookieName = firstPair.slice(0, eq).trim();
      const cookieVal = firstPair.slice(eq + 1).trim();
      if (cookieVal.length >= 8) {
        const isCsrf = /csrf|xsrf/i.test(cookieName);
        produced.push({
          hash: hashSecret(cookieVal),
          tokenKind: isCsrf ? 'csrf' : 'cookie',
          location: `Set-Cookie:${cookieName}`,
        });
      }
    }
  }

  for (const [k, v] of Object.entries(exchange.responseHeaders)) {
    if (/csrf|xsrf/i.test(k) && v.length >= 8) {
      produced.push({
        hash: hashSecret(v),
        tokenKind: 'csrf',
        location: `Header:${k}`,
      });
    }
  }

  const scanJson = (val: unknown, prefix: string, depth = 0): void => {
    if (depth > 5 || !val || typeof val !== 'object') return;
    if (Array.isArray(val)) return;
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const path = `${prefix}.${k}`;
      if (typeof v === 'string' && v.length >= 8) {
        const lower = k.toLowerCase();
        if (
          lower === 'access_token' ||
          lower === 'accesstoken' ||
          lower === 'token' ||
          lower === 'id_token' ||
          lower === 'jwt'
        ) {
          produced.push({ hash: hashSecret(v), tokenKind: 'bearer', location: `Body:${path}` });
        } else if (lower.includes('csrf') || lower.includes('xsrf')) {
          produced.push({ hash: hashSecret(v), tokenKind: 'csrf', location: `Body:${path}` });
        } else if (lower.includes('api_key') || lower.includes('apikey')) {
          produced.push({ hash: hashSecret(v), tokenKind: 'api-key', location: `Body:${path}` });
        }
      } else if (v && typeof v === 'object') {
        scanJson(v, path, depth + 1);
      }
    }
  };

  scanJson(exchange.responseJson, '$');
  return produced;
}

function extractConsumedTokens(
  exchange: RawHttpExchange
): Array<{ hash: string; tokenKind: 'bearer' | 'csrf' | 'cookie' | 'api-key'; location: string }> {
  const consumed: Array<{
    hash: string;
    tokenKind: 'bearer' | 'csrf' | 'cookie' | 'api-key';
    location: string;
  }> = [];

  const auth = exchange.headers['authorization'];
  if (auth && /^bearer\s+/i.test(auth)) {
    const tok = auth.replace(/^bearer\s+/i, '').trim();
    if (tok.length >= 8) {
      consumed.push({ hash: hashSecret(tok), tokenKind: 'bearer', location: 'Header:authorization' });
    }
  }

  for (const [k, v] of Object.entries(exchange.headers)) {
    if (/^(?:x-csrf-token|x-xsrf-token|csrf-token)$/i.test(k) && v.length >= 8) {
      consumed.push({ hash: hashSecret(v), tokenKind: 'csrf', location: `Header:${k}` });
    } else if (/^(?:x-api-key|api-key|x-auth-token)$/i.test(k) && v.length >= 8) {
      consumed.push({ hash: hashSecret(v), tokenKind: 'api-key', location: `Header:${k}` });
    }
  }

  const cookie = exchange.headers['cookie'];
  if (cookie) {
    for (const part of cookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const name = part.slice(0, eq).trim();
      const val = part.slice(eq + 1).trim();
      if (val.length >= 8) {
        consumed.push({
          hash: hashSecret(val),
          tokenKind: /csrf|xsrf/i.test(name) ? 'csrf' : 'cookie',
          location: `Cookie:${name}`,
        });
      }
    }
  }

  return consumed;
}

function detectPagination(
  entries: PathClusterEntry[],
  querySpecs: QueryParameterSpec[]
): PaginationSpec | undefined {
  const queryNames = new Set(querySpecs.map((q) => q.name.toLowerCase()));
  const limitParam = querySpecs.find((q) =>
    /^(?:limit|per_page|pagesize|page_size|count|first)$/i.test(q.name)
  )?.name;

  const cursorParam = querySpecs.find((q) =>
    /^(?:cursor|after|next_cursor|nextcursor|page_token|pagetoken|nextpagetoken)$/i.test(q.name)
  )?.name;

  // Check Link header
  for (const { exchange } of entries) {
    const link = exchange.responseHeaders['link'];
    if (link && /rel=["']?next["']?/i.test(link)) {
      const out: PaginationSpec = { style: 'link-header' };
      if (cursorParam) out.requestParam = cursorParam;
      if (limitParam) out.limitParam = limitParam;
      return out;
    }
  }

  // Check response JSON for cursor fields
  const cursorPaths = [
    'nextCursor',
    'next_cursor',
    'cursor',
    'nextPageToken',
    'next_page_token',
    'pageInfo.endCursor',
    'meta.nextCursor',
    'pagination.next_cursor',
  ];

  const findCursorPath = (obj: unknown): string | undefined => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
    const rec = obj as Record<string, unknown>;
    for (const candidate of cursorPaths) {
      const segs = candidate.split('.');
      let cur: unknown = rec;
      for (const s of segs) {
        if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
          cur = (cur as Record<string, unknown>)[s];
        } else {
          cur = undefined;
          break;
        }
      }
      if (typeof cur === 'string' && cur.length > 0) return candidate;
    }
    return undefined;
  };

  let responseCursorPath: string | undefined;
  for (const { exchange } of entries) {
    responseCursorPath = findCursorPath(exchange.responseJson);
    if (responseCursorPath) break;
  }

  if (cursorParam || responseCursorPath) {
    const out: PaginationSpec = { style: 'cursor' };
    if (cursorParam) out.requestParam = cursorParam;
    if (limitParam) out.limitParam = limitParam;
    if (responseCursorPath) out.responseCursorPath = responseCursorPath;
    return out;
  }

  if (queryNames.has('offset') && limitParam) {
    return { style: 'offset', requestParam: 'offset', limitParam };
  }

  if (queryNames.has('page')) {
    const out: PaginationSpec = { style: 'page', requestParam: 'page' };
    if (limitParam) out.limitParam = limitParam;
    return out;
  }

  return undefined;
}

function staticPatternMatchesEndpoint(
  candidate: StaticEndpointCandidate,
  endpoint: EndpointSpec
): boolean {
  if (candidate.graphqlOperation && endpoint.graphql) {
    return candidate.graphqlOperation === endpoint.graphql.operationName;
  }
  if (candidate.method !== endpoint.httpMethod) return false;
  if (candidate.origin && candidate.origin !== endpoint.baseUrl) return false;

  const candSegs = candidate.pathPattern.split('/').filter(Boolean);
  const epSegs = endpoint.pathTemplate.split('/').filter(Boolean);
  if (candSegs.length !== epSegs.length) return false;

  for (let i = 0; i < candSegs.length; i++) {
    const c = candSegs[i]!;
    const e = epSegs[i]!;
    const cParam = c.startsWith('{') && c.endsWith('}');
    const eParam = e.startsWith('{') && e.endsWith('}');
    if (cParam || eParam) continue;
    if (c.toLowerCase() !== e.toLowerCase()) return false;
  }
  return true;
}

export interface AnalyzeOptions {
  clientName?: string;
  baseUrlOverride?: string;
  includeHtml?: boolean;
  rawFileBytes?: number;
  staticCandidates?: StaticEndpointCandidate[];
}

/**
 * Transforms raw captured HTTP exchanges and static bundle candidates into a redacted,
 * schema-unified `ApiModel`.
 */
export function analyzeTraffic(
  exchanges: RawHttpExchange[],
  options: AnalyzeOptions = {}
): ApiModel {
  const filtered = filterTraffic(exchanges, { includeHtml: options.includeHtml ?? false });
  const droppedByReason: Record<string, number> = {};
  const keptExchanges: RawHttpExchange[] = [];

  for (const item of filtered) {
    if (!item.kept && item.dropReason) {
      droppedByReason[item.dropReason] = (droppedByReason[item.dropReason] ?? 0) + 1;
    } else {
      keptExchanges.push(item.exchange);
    }
  }

  const parsedEntries: PathClusterEntry[] = [];
  const warnings: string[] = [];

  for (const ex of keptExchanges) {
    try {
      const parts = parseUrlParts(ex.url);
      const pathname = `/${parts.segments.join('/')}`;
      const graphql = extractGraphQlInfo(ex, pathname);
      const entry: PathClusterEntry = {
        exchange: ex,
        baseUrl: options.baseUrlOverride || parts.baseUrl,
        segments: parts.segments,
      };
      if (graphql) entry.graphql = graphql;
      parsedEntries.push(entry);
    } catch {
      warnings.push(`Skipped exchange ${ex.id} with unparseable URL: ${ex.url}`);
    }
  }

  const clusters = clusterEntries(parsedEntries);
  const usedMethodNames = new Set<string>();
  const authSchemeMap = new Map<string, AuthSchemeSpec>();
  const rateLimitHeaders = new Set<string>();
  let observed429 = false;
  let observedLimit: number | undefined;
  let observedRetryAfter: number | undefined;

  const redactions: RedactionFinding[] = [];
  const fixtures: ReplayFixture[] = [];
  const endpoints: EndpointSpec[] = [];

  // Map exchangeId -> endpointId & methodName for flow dependency correlation
  const exchangeToEndpoint = new Map<string, { endpointId: string; methodName: string }>();

  // Pre-assign method names and endpoint IDs deterministically
  const clusterMeta = clusters.map((cluster, idx) => {
    const endpointId = `ep_${idx + 1}`;
    const methodName = buildMethodName(cluster, usedMethodNames);
    for (const item of cluster.entries) {
      exchangeToEndpoint.set(item.exchange.id, { endpointId, methodName });
    }
    return { cluster, endpointId, methodName };
  });

  // Detect token producer -> consumer edges BEFORE redaction
  const sortedKept = [...parsedEntries].sort((a, b) => a.exchange.sequence - b.exchange.sequence);
  const producedByHash = new Map<
    string,
    { endpointId: string; methodName: string; tokenKind: 'bearer' | 'csrf' | 'cookie' | 'api-key'; location: string }
  >();
  const flowEdges: FlowDependencyEdge[] = [];
  const seenEdges = new Set<string>();

  for (const item of sortedKept) {
    const owner = exchangeToEndpoint.get(item.exchange.id);
    if (!owner) continue;

    for (const cons of extractConsumedTokens(item.exchange)) {
      const producer = producedByHash.get(cons.hash);
      if (producer && producer.endpointId !== owner.endpointId) {
        const edgeKey = `${producer.endpointId}->${owner.endpointId}:${cons.tokenKind}:${cons.location}`;
        if (!seenEdges.has(edgeKey)) {
          seenEdges.add(edgeKey);
          flowEdges.push({
            fromEndpointId: producer.endpointId,
            fromOperation: producer.methodName,
            toEndpointId: owner.endpointId,
            toOperation: owner.methodName,
            tokenKind: cons.tokenKind,
            sourceLocation: producer.location,
            targetLocation: cons.location,
          });
        }
      }
    }

    for (const prod of extractProducedTokens(item.exchange)) {
      producedByHash.set(prod.hash, {
        endpointId: owner.endpointId,
        methodName: owner.methodName,
        tokenKind: prod.tokenKind,
        location: prod.location,
      });
    }
  }

  const staticCandidates = options.staticCandidates ?? [];
  const matchedCandidateKeys = new Set<number>();

  for (const { cluster, endpointId, methodName } of clusterMeta) {
    // 1. Infer query parameter schemas across all samples
    const queryBuckets = new Map<string, { values: string[]; count: number }>();
    for (const { exchange } of cluster.entries) {
      const seenInSample = new Set<string>();
      for (const pair of exchange.query) {
        const bucket = queryBuckets.get(pair.name) ?? { values: [], count: 0 };
        bucket.values.push(pair.value);
        if (!seenInSample.has(pair.name)) {
          bucket.count++;
          seenInSample.add(pair.name);
        }
        queryBuckets.set(pair.name, bucket);
      }
    }

    const queryParams: QueryParameterSpec[] = [];
    for (const [name, bucket] of queryBuckets.entries()) {
      let schema: TypeNode = { kind: 'string' };
      const parsedVals = bucket.values.map((v) => {
        if (v === 'true' || v === 'false') return v === 'true';
        if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
        if (/^-?\d+\.\d+$/.test(v)) return Number.parseFloat(v);
        return v;
      });
      if (parsedVals.length > 0) {
        schema = inferTypeNode(parsedVals[0]);
        for (let i = 1; i < parsedVals.length; i++) {
          schema = mergeTypeNodes(schema, inferTypeNode(parsedVals[i]));
        }
        schema = annotateStringEnums(parsedVals, schema);
      }
      queryParams.push({
        name,
        required: bucket.count === cluster.entries.length && cluster.entries.length >= 2,
        schema,
        examples: [...new Set(bucket.values)].slice(0, 4),
      });
    }

    // 2. Infer request body schema (and GraphQL variables schema if GraphQL)
    let requestBodySchema: TypeNode | undefined;
    const requestSamples: unknown[] = [];
    let requestContentType: string | undefined;

    for (const { exchange } of cluster.entries) {
      if (exchange.requestContentType && !requestContentType) {
        requestContentType = exchange.requestContentType.split(';')[0]?.trim();
      }
      if (cluster.graphql && exchange.requestJson && typeof exchange.requestJson === 'object') {
        const vars = (exchange.requestJson as Record<string, unknown>).variables;
        if (vars !== undefined) requestSamples.push(vars);
      } else if (exchange.requestJson !== undefined) {
        requestSamples.push(exchange.requestJson);
      }
    }

    if (requestSamples.length > 0) {
      let merged = inferTypeNode(requestSamples[0]);
      for (let i = 1; i < requestSamples.length; i++) {
        merged = mergeTypeNodes(merged, inferTypeNode(requestSamples[i]));
      }
      requestBodySchema = annotateStringEnums(requestSamples, merged);
    }

    // 3. Infer response schemas grouped by HTTP status code
    const responseGroups = new Map<number, { samples: unknown[]; contentType?: string; count: number }>();
    for (const { exchange } of cluster.entries) {
      const status = exchange.responseStatus ?? 200;
      const group = responseGroups.get(status) ?? { samples: [], count: 0 };
      group.count++;
      if (!group.contentType && exchange.responseContentType) {
        const ct = exchange.responseContentType.split(';')[0]?.trim();
        if (ct) group.contentType = ct;
      }
      if (exchange.responseJson !== undefined) {
        group.samples.push(exchange.responseJson);
      }
      responseGroups.set(status, group);

      // Rate-limit observation
      if (status === 429) observed429 = true;
      for (const [hk, hv] of Object.entries(exchange.responseHeaders)) {
        if (/^(?:retry-after|x-ratelimit-|ratelimit-)/i.test(hk)) {
          rateLimitHeaders.add(hk);
          if (hk.toLowerCase() === 'retry-after' && /^\d+$/.test(hv)) {
            observedRetryAfter = Number.parseInt(hv, 10);
          }
          if (/ratelimit-limit$/i.test(hk) && /^\d+$/.test(hv)) {
            observedLimit = Number.parseInt(hv, 10);
          }
        }
      }
    }

    const responses: Record<number, EndpointResponseSpec> = {};
    for (const [status, group] of responseGroups.entries()) {
      let schema: TypeNode | undefined;
      if (group.samples.length > 0) {
        let merged = inferTypeNode(group.samples[0]);
        for (let i = 1; i < group.samples.length; i++) {
          merged = mergeTypeNodes(merged, inferTypeNode(group.samples[i]));
        }
        schema = annotateStringEnums(group.samples, merged);
      }
      const spec: EndpointResponseSpec = {
        status,
        sampleCount: group.count,
      };
      if (group.contentType) spec.contentType = group.contentType;
      if (schema) spec.schema = schema;
      responses[status] = spec;
    }

    // 4. Auth schemes & significant headers
    const epAuthIds = new Set<string>();
    const epHeaderNames = new Set<string>();

    for (const { exchange } of cluster.entries) {
      const sigHeaders = extractSignificantHeaders(exchange.headers);
      for (const [hk, hv] of Object.entries(sigHeaders)) {
        epHeaderNames.add(hk);
        if (hk === 'authorization') {
          if (/^bearer\s+/i.test(hv)) {
            const token = hv.replace(/^bearer\s+/i, '').trim();
            const jwtMeta = decodeJwtMetadata(token);
            const id = 'bearerAuth';
            epAuthIds.add(id);
            if (!authSchemeMap.has(id)) {
              authSchemeMap.set(id, {
                id,
                type: 'http-bearer',
                headerOrParamName: 'authorization',
                envVarName: 'API_TOKEN',
                ...(jwtMeta ? { jwtClaimKeys: jwtMeta.claimKeys } : {}),
                description: jwtMeta
                  ? `Bearer JWT token (observed claims: ${jwtMeta.claimKeys.join(', ')})`
                  : 'Bearer token sent in Authorization header',
              });
            }
          } else if (/^basic\s+/i.test(hv)) {
            const id = 'basicAuth';
            epAuthIds.add(id);
            if (!authSchemeMap.has(id)) {
              authSchemeMap.set(id, {
                id,
                type: 'http-basic',
                headerOrParamName: 'authorization',
                envVarName: 'API_BASIC_AUTH',
                description: 'HTTP Basic authentication header',
              });
            }
          }
        } else if (/^(?:x-api-key|api-key|x-auth-token|x-access-token)$/i.test(hk)) {
          const id = `apiKey_${toCamelCase(hk)}`;
          epAuthIds.add(id);
          if (!authSchemeMap.has(id)) {
            authSchemeMap.set(id, {
              id,
              type: 'apiKey-header',
              headerOrParamName: hk,
              envVarName: hk.toUpperCase().replace(/[^A-Z0-9]/g, '_'),
              description: `API key header (${hk})`,
            });
          }
        } else if (/^(?:x-csrf-token|x-xsrf-token|csrf-token)$/i.test(hk)) {
          const id = `csrf_${toCamelCase(hk)}`;
          epAuthIds.add(id);
          if (!authSchemeMap.has(id)) {
            authSchemeMap.set(id, {
              id,
              type: 'csrf-header',
              headerOrParamName: hk,
              envVarName: hk.toUpperCase().replace(/[^A-Z0-9]/g, '_'),
              description: `CSRF anti-forgery header (${hk})`,
            });
          }
        } else if (hk === 'cookie') {
          const id = 'cookieAuth';
          epAuthIds.add(id);
          if (!authSchemeMap.has(id)) {
            authSchemeMap.set(id, {
              id,
              type: 'cookie',
              headerOrParamName: 'cookie',
              envVarName: 'API_COOKIE',
              description: 'Session cookie authentication',
            });
          }
        }
      }

      for (const qp of exchange.query) {
        if (/^(?:api_key|apikey|token|access_token)$/i.test(qp.name)) {
          const id = `queryKey_${toCamelCase(qp.name)}`;
          epAuthIds.add(id);
          if (!authSchemeMap.has(id)) {
            authSchemeMap.set(id, {
              id,
              type: 'apiKey-query',
              headerOrParamName: qp.name,
              envVarName: qp.name.toUpperCase().replace(/[^A-Z0-9]/g, '_'),
              description: `Query parameter credential (${qp.name})`,
            });
          }
        }
      }
    }

    // 5. Build sanitized ReplayFixtures (representative first sample + additional distinct status samples)
    const seenStatusFixtures = new Set<number>();
    for (const { exchange } of cluster.entries) {
      const status = exchange.responseStatus ?? 200;
      if (seenStatusFixtures.has(status) && seenStatusFixtures.size >= 2) continue;
      seenStatusFixtures.add(status);

      const sigReqHeaders = extractSignificantHeaders(exchange.headers);
      const safeReqHeaders = redactHeaders(exchange.id, sigReqHeaders, redactions);
      const safeResHeaders = redactHeaders(exchange.id, exchange.responseHeaders, redactions);

      const queryMap: Record<string, string> = {};
      for (const q of exchange.query) queryMap[q.name] = q.value;
      const safeQuery = redactQueryMap(exchange.id, queryMap, redactions);

      const safeReqBody =
        exchange.requestJson !== undefined
          ? redactJsonPayload(exchange.id, exchange.requestJson, redactions)
          : undefined;
      const safeResBody =
        exchange.responseJson !== undefined
          ? redactJsonPayload(exchange.id, exchange.responseJson, redactions)
          : undefined;

      const parsedUrl = new URL(exchange.url);
      const fixture: ReplayFixture = {
        id: `fix_${fixtures.length + 1}`,
        endpointId,
        methodName,
        httpMethod: cluster.httpMethod,
        path: parsedUrl.pathname || '/',
        query: safeQuery,
        requestHeaders: safeReqHeaders,
        responseStatus: status,
        responseHeaders: safeResHeaders,
      };
      if (safeReqBody !== undefined) fixture.requestBody = safeReqBody;
      if (safeResBody !== undefined) fixture.responseBody = safeResBody;
      if (cluster.graphql) fixture.graphqlOperationName = cluster.graphql.operationName;
      fixtures.push(fixture);
    }

    // 6. Average latency
    const durations = cluster.entries
      .map((e) => e.exchange.durationMs)
      .filter((d): d is number => typeof d === 'number');
    const avgDuration =
      durations.length > 0
        ? Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length)
        : undefined;

    const pagination = detectPagination(cluster.entries, queryParams);
    const pascalBase = toPascalCase(methodName);

    const endpoint: EndpointSpec = {
      id: endpointId,
      methodName,
      httpMethod: cluster.httpMethod,
      baseUrl: cluster.baseUrl,
      pathTemplate: cluster.pathTemplate,
      summary: cluster.graphql
        ? `GraphQL ${cluster.graphql.operationType} ${cluster.graphql.operationName}`
        : `${cluster.httpMethod} ${cluster.pathTemplate}`,
      pathParams: cluster.pathParams,
      queryParams,
      requestHeaders: [...epHeaderNames].sort(),
      responses,
      authSchemeIds: [...epAuthIds].sort(),
      sampleCount: cluster.entries.length,
      matchedStaticSources: [],
    };

    if (cluster.graphql) endpoint.graphql = cluster.graphql;
    if (requestContentType) endpoint.requestContentType = requestContentType;
    if (requestBodySchema) {
      endpoint.requestBodySchema = requestBodySchema;
      endpoint.requestTypeName = `${pascalBase}Request`;
    }
    const primaryResponse = responses[200] ?? responses[201] ?? Object.values(responses)[0];
    if (primaryResponse?.schema) {
      endpoint.responseTypeName = `${pascalBase}Response`;
    }
    if (pagination) endpoint.pagination = pagination;
    if (avgDuration !== undefined) endpoint.averageDurationMs = avgDuration;

    staticCandidates.forEach((cand, idx) => {
      if (staticPatternMatchesEndpoint(cand, endpoint)) {
        matchedCandidateKeys.add(idx);
        endpoint.matchedStaticSources.push(`${cand.sourceFile}:${cand.line}`);
      }
    });

    endpoints.push(endpoint);
  }

  // Compute compression / distillation metrics
  const rawBytes =
    options.rawFileBytes ??
    exchanges.reduce((sum, ex) => sum + ex.rawByteLength, 0);

  const compactSpecForSizing = {
    baseUrls: [...new Set(endpoints.map((e) => e.baseUrl))],
    authSchemes: [...authSchemeMap.values()],
    endpoints: endpoints.map((e) => ({
      m: e.httpMethod,
      p: e.pathTemplate,
      q: e.queryParams.map((qp) => qp.name),
      req: e.requestBodySchema,
      res: Object.values(e.responses)[0]?.schema,
    })),
  };
  const distilledBytes = Buffer.byteLength(JSON.stringify(compactSpecForSizing), 'utf8');
  const reductionPercent =
    rawBytes > 0 ? Math.max(0, Math.round(((rawBytes - distilledBytes) / rawBytes) * 1000) / 10) : 0;
  const estimatedRawTokens = Math.ceil(rawBytes / 4);
  const estimatedDistilledTokens = Math.ceil(distilledBytes / 4);

  const stats: CompressionStats = {
    rawExchanges: exchanges.length,
    keptApiExchanges: keptExchanges.length,
    droppedExchanges: exchanges.length - keptExchanges.length,
    droppedByReason,
    rawBytes,
    distilledBytes,
    reductionPercent,
    estimatedRawTokens,
    estimatedDistilledTokens,
    tokenSavingsPercent: reductionPercent,
  };

  const baseUrls = [...new Set(endpoints.map((e) => e.baseUrl))];
  const primaryBaseUrl = options.baseUrlOverride || baseUrls[0] || 'https://api.example.com';

  const unexercisedStatic = staticCandidates.filter((_, idx) => !matchedCandidateKeys.has(idx));
  const dynamicOnlyEndpoints = endpoints
    .filter((ep) => staticCandidates.length > 0 && ep.matchedStaticSources.length === 0)
    .map((ep) => `${ep.httpMethod} ${ep.pathTemplate}`);

  const bundleCoverage: BundleCoverage = {
    staticCandidates,
    observedCount: matchedCandidateKeys.size,
    unexercisedStatic,
    dynamicOnlyEndpoints,
  };

  const rateLimits: RateLimitObservation = {
    headersObserved: [...rateLimitHeaders].sort(),
    observed429,
  };
  if (observedLimit !== undefined) rateLimits.limit = observedLimit;
  if (observedRetryAfter !== undefined) rateLimits.retryAfterSeconds = observedRetryAfter;

  const clientName =
    options.clientName ||
    deriveClientNameFromUrl(primaryBaseUrl);

  return {
    clientName,
    generatedAt: new Date().toISOString(),
    baseUrls,
    primaryBaseUrl,
    authSchemes: [...authSchemeMap.values()],
    flowDependencies: flowEdges,
    rateLimits,
    endpoints,
    fixtures,
    redactions,
    stats,
    bundleCoverage,
    warnings,
  };
}

function deriveClientNameFromUrl(rawUrl: string): string {
  try {
    const host = new URL(rawUrl).hostname.replace(/^www\./, '').replace(/^api\./, '');
    const stem = host.split('.')[0] || 'api';
    return `${toPascalCase(stem)}Client`;
  } catch {
    return 'ApiClient';
  }
}
