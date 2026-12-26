import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeTraffic, type RawHttpExchange } from '../src/index.js';

function makeJwt(sub: string): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ sub, role: 'member' })).toString('base64url');
  return `${h}.${p}.sig_demo_12345678`;
}

function makeExchange(partial: Partial<RawHttpExchange> & Pick<RawHttpExchange, 'id' | 'sequence' | 'method' | 'url'>): RawHttpExchange {
  return {
    source: 'test.har',
    sourceKind: 'har',
    headers: {},
    query: [],
    responseHeaders: {},
    rawByteLength: 500,
    ...partial,
  };
}

test('analyzeTraffic filters noise, redacts credentials, detects flow edges, and clusters path params', () => {
  const jwt = makeJwt('usr_900');
  const csrf = 'csrf_secret_token_9988';
  const apiKeyVal = 'ak_demo_secret_887766';

  const exchanges: RawHttpExchange[] = [
    makeExchange({
      id: 'ex-1',
      sequence: 0,
      method: 'GET',
      url: 'https://app.example.com/assets/main.css',
      responseStatus: 200,
      responseContentType: 'text/css',
      rawByteLength: 12000,
    }),
    makeExchange({
      id: 'ex-2',
      sequence: 1,
      method: 'POST',
      url: 'https://www.google-analytics.com/g/collect',
      responseStatus: 204,
      rawByteLength: 800,
    }),
    makeExchange({
      id: 'ex-3',
      sequence: 2,
      method: 'OPTIONS',
      url: 'https://api.example.com/v1/orders',
      responseStatus: 204,
    }),
    makeExchange({
      id: 'ex-4',
      sequence: 3,
      method: 'GET',
      url: 'https://app.example.com/dashboard',
      headers: { 'sec-fetch-dest': 'document' },
      responseStatus: 200,
      responseContentType: 'text/html; charset=utf-8',
      rawByteLength: 9000,
    }),
    makeExchange({
      id: 'ex-5',
      sequence: 4,
      method: 'POST',
      url: 'https://api.example.com/v1/auth/login',
      requestContentType: 'application/json',
      requestJson: { email: 'dev@example.com', password: 'super-secret-password' },
      responseStatus: 200,
      responseContentType: 'application/json',
      responseHeaders: {
        'content-type': 'application/json',
        'set-cookie': `XSRF-TOKEN=${csrf}; Path=/; HttpOnly`,
      },
      responseJson: { access_token: jwt, expires_in: 3600 },
    }),
    makeExchange({
      id: 'ex-6',
      sequence: 5,
      method: 'GET',
      url: 'https://api.example.com/v1/users/550e8400-e29b-41d4-a716-446655440000/orders?limit=10&api_key=' + apiKeyVal,
      headers: {
        authorization: `Bearer ${jwt}`,
        'x-api-key': apiKeyVal,
        'user-agent': 'Mozilla/5.0',
        'sec-ch-ua': '"Chromium";v="130"',
      },
      query: [
        { name: 'limit', value: '10' },
        { name: 'api_key', value: apiKeyVal },
      ],
      responseStatus: 200,
      responseContentType: 'application/json',
      responseHeaders: { 'content-type': 'application/json', 'x-ratelimit-limit': '60' },
      responseJson: {
        items: [{ id: 'ord_101', state: 'open', note: null }],
        nextCursor: 'cur_2',
      },
    }),
    makeExchange({
      id: 'ex-7',
      sequence: 6,
      method: 'GET',
      url: 'https://api.example.com/v1/users/660e8400-e29b-41d4-a716-446655440111/orders?limit=10&cursor=cur_2&api_key=' + apiKeyVal,
      headers: {
        authorization: `Bearer ${jwt}`,
        'x-api-key': apiKeyVal,
      },
      query: [
        { name: 'limit', value: '10' },
        { name: 'cursor', value: 'cur_2' },
        { name: 'api_key', value: apiKeyVal },
      ],
      responseStatus: 200,
      responseContentType: 'application/json',
      responseJson: {
        items: [{ id: 'ord_102', state: 'paid', note: 'express', trackingId: 'trk_9' }],
        nextCursor: null,
      },
    }),
    makeExchange({
      id: 'ex-8',
      sequence: 7,
      method: 'GET',
      url: 'https://api.example.com/v1/users/770e8400-e29b-41d4-a716-446655440222/orders?limit=10&cursor=cur_3&api_key=' + apiKeyVal,
      headers: {
        authorization: `Bearer ${jwt}`,
        'x-api-key': apiKeyVal,
      },
      query: [
        { name: 'limit', value: '10' },
        { name: 'cursor', value: 'cur_3' },
        { name: 'api_key', value: apiKeyVal },
      ],
      responseStatus: 200,
      responseContentType: 'application/json',
      responseJson: {
        items: [{ id: 'ord_103', state: 'shipped', note: null }],
        nextCursor: null,
      },
    }),
    makeExchange({
      id: 'ex-9',
      sequence: 8,
      method: 'POST',
      url: 'https://api.example.com/v1/orders',
      headers: {
        authorization: `Bearer ${jwt}`,
        'x-csrf-token': csrf,
      },
      requestJson: { sku: 'ABC-1', qty: 2 },
      responseStatus: 429,
      responseHeaders: { 'retry-after': '3' },
      responseJson: { error: 'rate_limited' },
    }),
    makeExchange({
      id: 'ex-10',
      sequence: 9,
      method: 'POST',
      url: 'https://api.example.com/graphql',
      headers: { authorization: `Bearer ${jwt}` },
      requestJson: {
        operationName: 'GetAccount',
        query: 'query GetAccount { me { id } }',
        variables: { includeBilling: true },
      },
      responseStatus: 200,
      responseJson: { data: { me: { id: 'usr_900' } } },
    }),
    makeExchange({
      id: 'ex-11',
      sequence: 10,
      method: 'POST',
      url: 'https://api.example.com/graphql',
      headers: { authorization: `Bearer ${jwt}` },
      requestJson: {
        operationName: 'RenameAccount',
        query: 'mutation RenameAccount($name: String!) { rename(name: $name) { ok } }',
        variables: { name: 'Acme' },
      },
      responseStatus: 200,
      responseJson: { data: { rename: { ok: true } } },
    }),
  ];

  const model = analyzeTraffic(exchanges);

  // Noise drops
  assert.equal(model.stats.rawExchanges, 11);
  assert.equal(model.stats.keptApiExchanges, 7);
  assert.equal(model.stats.droppedExchanges, 4);
  assert.equal(model.stats.droppedByReason['static-asset'], 1);
  assert.equal(model.stats.droppedByReason['analytics-tracker'], 1);
  assert.equal(model.stats.droppedByReason['preflight-options'], 1);
  assert.equal(model.stats.droppedByReason['html-document'], 1);

  // Path clustering & GraphQL splitting
  const paths = model.endpoints.map((e) =>
    e.graphql ? `${e.httpMethod} ${e.pathTemplate}::${e.graphql.operationName}` : `${e.httpMethod} ${e.pathTemplate}`
  );
  assert.ok(paths.includes('POST /v1/auth/login'));
  assert.ok(paths.includes('GET /v1/users/{userId}/orders'));
  assert.ok(paths.includes('POST /v1/orders'));
  assert.ok(paths.includes('POST /graphql::GetAccount'));
  assert.ok(paths.includes('POST /graphql::RenameAccount'));

  // Auth & CSRF flow detection
  assert.ok(model.authSchemes.some((s) => s.type === 'http-bearer' && s.jwtClaimKeys?.includes('sub')));
  assert.ok(model.authSchemes.some((s) => s.type === 'csrf-header' && s.headerOrParamName === 'x-csrf-token'));
  assert.ok(
    model.flowDependencies.some(
      (d) =>
        d.fromOperation === 'createAuthLogin' &&
        d.toOperation === 'createOrders' &&
        d.tokenKind === 'csrf'
    )
  );
  assert.ok(
    model.flowDependencies.some(
      (d) =>
        d.fromOperation === 'createAuthLogin' &&
        d.tokenKind === 'bearer'
    )
  );

  // Pagination & rate limits
  const ordersEp = model.endpoints.find((e) => e.pathTemplate === '/v1/users/{userId}/orders');
  assert.ok(ordersEp);
  assert.equal(ordersEp.pagination?.style, 'cursor');
  assert.equal(ordersEp.pagination?.responseCursorPath, 'nextCursor');
  assert.equal(model.rateLimits.observed429, true);
  assert.equal(model.rateLimits.retryAfterSeconds, 3);

  // Schema unification: optional trackingId, nullable note, enum state across 3 samples
  const orderRes = ordersEp.responses[200]?.schema;
  assert.equal(orderRes?.kind, 'object');
  if (orderRes?.kind === 'object') {
    const itemsProp = orderRes.properties.items?.schema;
    assert.equal(itemsProp?.kind, 'array');
    if (itemsProp?.kind === 'array' && itemsProp.items.kind === 'object') {
      assert.equal(itemsProp.items.properties.trackingId?.required, false);
      assert.equal(itemsProp.items.properties.note?.nullable, true);
      const stateSchema = itemsProp.items.properties.state?.schema;
      assert.equal(stateSchema?.kind, 'string');
      if (stateSchema?.kind === 'string') {
        assert.deepEqual(stateSchema.enumValues, ['open', 'paid', 'shipped']);
      }
    }
  }

  // Secret redaction: ensure no raw token/password/apiKey leaked into fixtures
  const serializedFixtures = JSON.stringify(model.fixtures);
  assert.ok(!serializedFixtures.includes(jwt));
  assert.ok(!serializedFixtures.includes(csrf));
  assert.ok(!serializedFixtures.includes(apiKeyVal));
  assert.ok(!serializedFixtures.includes('super-secret-password'));
});
