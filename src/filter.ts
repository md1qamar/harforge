import type { DropReason, FilteredExchange, RawHttpExchange } from './types.js';

const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.scss',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.mp4',
  '.webm',
  '.mp3',
  '.wav',
  '.ogg',
  '.wasm',
  '.pdf',
]);

const ANALYTICS_DOMAINS = [
  'google-analytics.com',
  'analytics.google.com',
  'googletagmanager.com',
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'segment.io',
  'segment.com',
  'sentry.io',
  'mixpanel.com',
  'amplitude.com',
  'hotjar.com',
  'clarity.ms',
  'datadoghq.com',
  'browser-intake-datadoghq.com',
  'newrelic.com',
  'nr-data.net',
  'fullstory.com',
  'posthog.com',
  'heapanalytics.com',
  'intercom.io',
  'connect.facebook.net',
  'plausible.io',
];

const ANALYTICS_PATH_PATTERNS = [
  /\/gtag\/js\b/i,
  /\/g\/collect\b/i,
  /\/cdn-cgi\/(?:rum|trace|challenge-platform)\b/i,
  /\/_vercel\/(?:insights|speed-insights)\b/i,
  /\/api\/(?:telemetry|analytics|metrics-beacon)\b/i,
  /\/beacon(?:\.min)?\.js\b/i,
];

const BROWSER_BOILERPLATE_HEADERS = new Set([
  'host',
  'connection',
  'content-length',
  'accept-encoding',
  'accept-language',
  'user-agent',
  'origin',
  'referer',
  'cache-control',
  'pragma',
  'priority',
  'te',
  'dnt',
  'upgrade-insecure-requests',
]);

export function isBoilerplateHeader(headerName: string): boolean {
  const lower = headerName.toLowerCase();
  if (BROWSER_BOILERPLATE_HEADERS.has(lower)) return true;
  return lower.startsWith('sec-ch-') || lower.startsWith('sec-fetch-');
}

export function extractSignificantHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!isBoilerplateHeader(key)) {
      out[key] = value;
    }
  }
  return out;
}

function classifyDropReason(
  exchange: RawHttpExchange,
  includeHtml: boolean
): DropReason | undefined {
  const lowerUrl = exchange.url.toLowerCase();
  if (
    lowerUrl.startsWith('chrome-extension://') ||
    lowerUrl.startsWith('moz-extension://') ||
    lowerUrl.startsWith('about:') ||
    lowerUrl.startsWith('data:') ||
    lowerUrl.startsWith('blob:')
  ) {
    return 'browser-internal';
  }

  if (exchange.method === 'OPTIONS') {
    return 'preflight-options';
  }

  let parsed: URL;
  try {
    parsed = new URL(exchange.url);
  } catch {
    return 'browser-internal';
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();

  if (
    ANALYTICS_DOMAINS.some((dom) => host === dom || host.endsWith(`.${dom}`)) ||
    ANALYTICS_PATH_PATTERNS.some((re) => re.test(pathname))
  ) {
    return 'analytics-tracker';
  }

  const dotIdx = pathname.lastIndexOf('.');
  if (dotIdx > pathname.lastIndexOf('/')) {
    const ext = pathname.slice(dotIdx);
    if (STATIC_ASSET_EXTENSIONS.has(ext) && exchange.responseJson === undefined) {
      return 'static-asset';
    }
  }

  if (
    pathname.includes('/_next/static/') ||
    pathname.includes('/static/chunks/') ||
    pathname === '/favicon.ico' ||
    pathname === '/robots.txt'
  ) {
    return 'static-asset';
  }

  const resMime = (exchange.responseContentType || '').toLowerCase();
  if (
    resMime.startsWith('image/') ||
    resMime.startsWith('font/') ||
    resMime.startsWith('audio/') ||
    resMime.startsWith('video/') ||
    resMime.includes('text/css') ||
    resMime.includes('javascript')
  ) {
    return 'static-asset';
  }

  if (!includeHtml && resMime.includes('text/html') && exchange.responseJson === undefined) {
    const secDest = (exchange.headers['sec-fetch-dest'] || '').toLowerCase();
    const isApiLikePath = /\/(?:api|v\d+|graphql|rest|rpc)\b/i.test(pathname);
    if (!isApiLikePath && (secDest === 'document' || exchange.method === 'GET')) {
      return 'html-document';
    }
  }

  return undefined;
}

/**
 * Classifies and filters non-API noise from captured HTTP exchanges.
 */
export function filterTraffic(
  exchanges: RawHttpExchange[],
  options: { includeHtml?: boolean } = {}
): FilteredExchange[] {
  const includeHtml = options.includeHtml === true;
  return exchanges.map((exchange) => {
    const dropReason = classifyDropReason(exchange, includeHtml);
    if (dropReason) {
      return { exchange, kept: false, dropReason };
    }
    return { exchange, kept: true };
  });
}
