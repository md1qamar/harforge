import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractBundleEndpoints,
  parseCurlContent,
  parseHarContent,
  parseNdjsonContent,
} from '../src/index.js';

test('parseHarContent decodes base64 JSON responses, form params, and skips binary images', () => {
  const encodedJson = Buffer.from(JSON.stringify({ id: 'usr_1', active: true }), 'utf8').toString('base64');
  const har = {
    log: {
      version: '1.2',
      entries: [
        {
          startedDateTime: '2026-12-26T09:00:00.000Z',
          time: 24.4,
          request: {
            method: 'POST',
            url: 'https://api.example.com/v1/users?role=admin',
            headers: [
              { name: 'Content-Type', value: 'application/x-www-form-urlencoded' },
              { name: 'X-Trace', value: 'tr-1' },
            ],
            queryString: [{ name: 'role', value: 'admin' }],
            postData: {
              mimeType: 'application/x-www-form-urlencoded',
              params: [{ name: 'name', value: 'Ada' }],
            },
          },
          response: {
            status: 201,
            statusText: 'Created',
            headers: [{ name: 'Content-Type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              encoding: 'base64',
              text: encodedJson,
            },
          },
        },
        {
          request: { method: 'GET', url: 'https://cdn.example.com/logo.png', headers: [] },
          response: {
            status: 200,
            headers: [{ name: 'Content-Type', value: 'image/png' }],
            content: { mimeType: 'image/png', encoding: 'base64', text: 'iVBORw0KGgo=' },
          },
        },
      ],
    },
  };

  const parsed = parseHarContent(JSON.stringify(har), 'sample.har');
  assert.equal(parsed.length, 2);
  const first = parsed[0]!;
  assert.equal(first.method, 'POST');
  assert.deepEqual(first.query, [{ name: 'role', value: 'admin' }]);
  assert.deepEqual(first.requestJson, { name: 'Ada' });
  assert.deepEqual(first.responseJson, { id: 'usr_1', active: true });
  assert.equal(first.durationMs, 24);

  const second = parsed[1]!;
  assert.equal(second.responseBodyRaw, undefined);
});

test('parseCurlContent parses multi-line bash & PowerShell commands, --json, -G, -b, and -u', () => {
  const script = `
    # Create item
    curl -X POST https://api.acme.dev/v1/items \\
      -H 'Authorization: Bearer tok_demo_123456' \\
      -b "session=sess_abc; prefs=dark" \\
      --json '{"title":"Widget","price":19.5}'

    curl -G https://api.acme.dev/v1/search ^
      -d "q=widgets" ^
      -d "limit=10" ^
      -u "alice:demo-pass"
  `;

  const parsed = parseCurlContent(script, 'requests.sh');
  assert.equal(parsed.length, 2);

  const postReq = parsed[0]!;
  assert.equal(postReq.method, 'POST');
  assert.equal(postReq.headers['authorization'], 'Bearer tok_demo_123456');
  assert.equal(postReq.headers['cookie'], 'session=sess_abc; prefs=dark');
  assert.equal(postReq.headers['content-type'], 'application/json');
  assert.deepEqual(postReq.requestJson, { title: 'Widget', price: 19.5 });

  const getReq = parsed[1]!;
  assert.equal(getReq.method, 'GET');
  assert.deepEqual(getReq.query, [
    { name: 'q', value: 'widgets' },
    { name: 'limit', value: '10' },
  ]);
  assert.match(getReq.headers['authorization'] || '', /^Basic /);
});

test('parseNdjsonContent parses JSONL network traces cleanly', () => {
  const ndjson = [
    JSON.stringify({
      method: 'GET',
      url: 'https://api.acme.dev/v2/projects?page=1',
      headers: { 'x-api-key': 'key_demo_999' },
      responseStatus: 200,
      responseHeaders: { 'content-type': 'application/json' },
      responseBody: { projects: [{ id: 1, name: 'Alpha' }] },
      durationMs: 18,
    }),
    JSON.stringify({
      method: 'DELETE',
      url: 'https://api.acme.dev/v2/projects/1',
      status: 204,
    }),
  ].join('\n');

  const parsed = parseNdjsonContent(ndjson, 'trace.ndjson');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]!.method, 'GET');
  assert.deepEqual(parsed[0]!.responseJson, { projects: [{ id: 1, name: 'Alpha' }] });
  assert.equal(parsed[1]!.responseStatus, 204);
});

test('extractBundleEndpoints extracts fetch, axios, XHR, and GraphQL operations while ignoring comments', () => {
  const bundle = `
    // fetch('/api/ignored-comment')
    /* axios.post('/api/also-ignored') */
    const API_BASE = 'https://api.acme.dev/v1';
    export async function getUser(userId) {
      return fetch(\`\${API_BASE}/users/\${userId}\`, { method: 'GET' });
    }
    export async function createOrder(payload) {
      return axios.post(API_BASE + '/orders', payload);
    }
    export function legacyCall() {
      const xhr = new XMLHttpRequest();
      xhr.open('PATCH', '/api/legacy/settings');
    }
    const QUERY = \`query ListInvoices($orgId: ID!) { invoices(orgId: $orgId) { id } }\`;
  `;

  const candidates = extractBundleEndpoints(bundle, 'app.bundle.js');
  const keys = candidates.map((c) => `${c.method} ${c.pathPattern}${c.graphqlOperation ? `:${c.graphqlOperation}` : ''}`);

  assert.ok(keys.includes('GET /v1/users/{userId}'));
  assert.ok(keys.includes('POST /v1/orders'));
  assert.ok(keys.includes('PATCH /api/legacy/settings'));
  assert.ok(keys.includes('POST /graphql:ListInvoices'));
  assert.ok(!keys.some((k) => k.includes('ignored')));
});
