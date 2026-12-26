import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApiModelFromPaths, writeGeneratedArtifacts } from './forge.js';
import { formatApiReport } from './reporters/formatters.js';
import { verifyGeneratedDir } from './verifier.js';

function createSampleJwt(sub: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub, scope: 'orders:read orders:write', iss: 'demo-auth' })
  ).toString('base64url');
  return `${header}.${payload}.demo_signature_0123456789abcdef`;
}

/**
 * Runs a complete self-contained offline demonstration of `harforge`:
 * creates a realistic noisy HAR + frontend JS bundle in a temporary or specified folder,
 * distills it into typed SDK + OpenAPI 3.1 + SKILL.md, and runs live HTTP replay verification.
 */
export async function runDemo(options: { outDir?: string; cleanup?: boolean } = {}): Promise<{
  summaryText: string;
  outDir: string;
  passed: boolean;
}> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harforge-demo-'));
  const workDir = options.outDir ? path.resolve(options.outDir) : path.join(tempRoot, 'sdk');
  const demoJwt = createSampleJwt('usr_42');
  const demoCsrf = 'csrf_nonce_998877665544';
  const fillerJs = '/* vendor bundle */\n' + 'console.log(1);\n'.repeat(180);

  const sampleHar = {
    log: {
      version: '1.2',
      entries: [
        {
          startedDateTime: '2026-12-26T08:00:00.000Z',
          time: 14,
          request: { method: 'GET', url: 'https://shop.example.com/static/chunks/app.js', headers: [] },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/javascript' }],
            content: { mimeType: 'application/javascript', text: fillerJs },
          },
        },
        {
          startedDateTime: '2026-12-26T08:00:00.200Z',
          time: 12,
          request: {
            method: 'POST',
            url: 'https://www.google-analytics.com/g/collect?v=2&tid=G-DEMO',
            headers: [],
          },
          response: { status: 204, headers: [], content: { mimeType: 'text/plain', text: '' } },
        },
        {
          startedDateTime: '2026-12-26T08:00:00.300Z',
          time: 6,
          request: { method: 'OPTIONS', url: 'https://api.shop.example.com/v1/orders', headers: [] },
          response: { status: 204, headers: [], content: { mimeType: 'text/plain', text: '' } },
        },
        {
          startedDateTime: '2026-12-26T08:00:01.000Z',
          time: 42,
          request: {
            method: 'POST',
            url: 'https://api.shop.example.com/v1/auth/login',
            headers: [
              { name: 'content-type', value: 'application/json' },
              { name: 'user-agent', value: 'Mozilla/5.0 Demo' },
              { name: 'sec-fetch-mode', value: 'cors' },
            ],
            postData: {
              mimeType: 'application/json',
              text: JSON.stringify({ email: 'alice@example.com', password: 'demo-password-999' }),
            },
          },
          response: {
            status: 200,
            headers: [
              { name: 'content-type', value: 'application/json' },
              { name: 'set-cookie', value: `XSRF-TOKEN=${demoCsrf}; Path=/; SameSite=Lax` },
            ],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ access_token: demoJwt, expires_in: 3600 }),
            },
          },
        },
        {
          startedDateTime: '2026-12-26T08:00:01.500Z',
          time: 31,
          request: {
            method: 'GET',
            url: 'https://api.shop.example.com/v1/orders?limit=2',
            headers: [{ name: 'authorization', value: `Bearer ${demoJwt}` }],
          },
          response: {
            status: 200,
            headers: [
              { name: 'content-type', value: 'application/json' },
              { name: 'x-ratelimit-limit', value: '120' },
            ],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({
                items: [
                  { id: 'ord_1001', status: 'paid', totalCents: 2499 },
                  { id: 'ord_1002', status: 'pending', totalCents: 4900 },
                ],
                nextCursor: 'cur_page_2',
              }),
            },
          },
        },
        {
          startedDateTime: '2026-12-26T08:00:02.000Z',
          time: 27,
          request: {
            method: 'GET',
            url: 'https://api.shop.example.com/v1/orders?limit=2&cursor=cur_page_2',
            headers: [{ name: 'authorization', value: `Bearer ${demoJwt}` }],
          },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({
                items: [{ id: 'ord_1003', status: 'shipped', totalCents: 1590, couponCode: 'WINTER10' }],
                nextCursor: null,
              }),
            },
          },
        },
        {
          startedDateTime: '2026-12-26T08:00:02.400Z',
          time: 35,
          request: {
            method: 'POST',
            url: 'https://api.shop.example.com/v1/orders',
            headers: [
              { name: 'authorization', value: `Bearer ${demoJwt}` },
              { name: 'x-csrf-token', value: demoCsrf },
              { name: 'content-type', value: 'application/json' },
            ],
            postData: {
              mimeType: 'application/json',
              text: JSON.stringify({ sku: 'SKU-42', quantity: 1 }),
            },
          },
          response: {
            status: 201,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ id: 'ord_1004', status: 'pending', totalCents: 3200 }),
            },
          },
        },
        {
          startedDateTime: '2026-12-26T08:00:02.900Z',
          time: 18,
          request: {
            method: 'GET',
            url: 'https://api.shop.example.com/v1/orders/ord_1004',
            headers: [{ name: 'authorization', value: `Bearer ${demoJwt}` }],
          },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ id: 'ord_1004', status: 'pending', totalCents: 3200 }),
            },
          },
        },
        {
          startedDateTime: '2026-12-26T08:00:03.200Z',
          time: 21,
          request: {
            method: 'POST',
            url: 'https://api.shop.example.com/graphql',
            headers: [
              { name: 'authorization', value: `Bearer ${demoJwt}` },
              { name: 'content-type', value: 'application/json' },
            ],
            postData: {
              mimeType: 'application/json',
              text: JSON.stringify({
                operationName: 'GetProfile',
                query: 'query GetProfile($id: ID!) { user(id: $id) { id plan } }',
                variables: { id: 'usr_42' },
              }),
            },
          },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ data: { user: { id: 'usr_42', plan: 'pro' } } }),
            },
          },
        },
      ],
    },
  };

  const sampleBundle = `
    const API_BASE = 'https://api.shop.example.com';
    export async function fetchOrder(orderId) {
      return fetch(\`\${API_BASE}/v1/orders/\${orderId}\`);
    }
    export async function refundOrder(orderId) {
      return fetch(\`\${API_BASE}/v1/orders/\${orderId}/refund\`, { method: 'POST' });
    }
  `;

  const harPath = path.join(tempRoot, 'capture.har');
  const bundlePath = path.join(tempRoot, 'frontend.js');
  fs.writeFileSync(harPath, JSON.stringify(sampleHar, null, 2), 'utf8');
  fs.writeFileSync(bundlePath, sampleBundle, 'utf8');

  try {
    const model = buildApiModelFromPaths({
      inputs: [harPath],
      bundleInputs: [bundlePath],
      clientName: 'ShopClient',
    });
    const written = writeGeneratedArtifacts(model, workDir);
    const verifyReport = await verifyGeneratedDir(written.outDir);

    const summaryLines = [
      '=== harforge Demo :: Zero-LLM API Reverse-Engineering ===',
      formatApiReport(model, 'text', verifyReport),
      '',
      `Generated ${written.files.length} files: ${written.files.map((f) => path.basename(f)).join(', ')}`,
    ];

    return {
      summaryText: summaryLines.join('\n'),
      outDir: written.outDir,
      passed: verifyReport.passed,
    };
  } finally {
    if (options.cleanup !== false && !options.outDir) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
}
