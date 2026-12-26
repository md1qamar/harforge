import type { ApiModel } from '../types.js';

/**
 * Generates an offline `node:test` contract test script (`client.contract.test.mjs`)
 * that boots an ephemeral local HTTP replay server from `fixtures.json` and exercises
 * every generated SDK method against sanitized responses.
 */
export function generateContractTestScript(model: ApiModel): string {
  const endpointLookup = new Map(model.endpoints.map((e) => [e.id, e]));
  const fixtureArgMap: Record<string, unknown> = {};

  for (const fix of model.fixtures) {
    const ep = endpointLookup.get(fix.endpointId);
    if (!ep) continue;

    const inputObj: Record<string, unknown> = {};
    if (ep.pathParams.length > 0) {
      const segs = fix.path.split('/').filter(Boolean);
      const tmplSegs = ep.pathTemplate.split('/').filter(Boolean);
      const pathMap: Record<string, string | number> = {};
      for (let i = 0; i < tmplSegs.length; i++) {
        const ts = tmplSegs[i]!;
        if (ts.startsWith('{') && ts.endsWith('}')) {
          const pname = ts.slice(1, -1);
          const pp = ep.pathParams.find((p) => p.name === pname);
          const rawVal = segs[i] ?? '';
          pathMap[pname] = pp?.inferredType === 'integer' ? Number.parseInt(rawVal, 10) : rawVal;
        }
      }
      inputObj.path = pathMap;
    }

    if (ep.queryParams.length > 0 && Object.keys(fix.query).length > 0) {
      const typedQuery: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(fix.query)) {
        if (v === 'true') typedQuery[k] = true;
        else if (v === 'false') typedQuery[k] = false;
        else if (/^-?\d+$/.test(v)) typedQuery[k] = Number.parseInt(v, 10);
        else typedQuery[k] = v;
      }
      inputObj.query = typedQuery;
    }

    if (ep.requestBodySchema && fix.requestBody !== undefined) {
      if (ep.graphql && typeof fix.requestBody === 'object' && fix.requestBody !== null) {
        inputObj.variables = (fix.requestBody as Record<string, unknown>).variables ?? {};
      } else {
        inputObj.body = fix.requestBody;
      }
    }

    fixtureArgMap[fix.id] = inputObj;
  }

  return `import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ${model.clientName}, HarforgeApiError } from './client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));
const invocationInputs = ${JSON.stringify(fixtureArgMap, null, 2)};

test('${model.clientName} offline contract replay suite', async () => {
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody;
      if (rawBody) {
        try { parsedBody = JSON.parse(rawBody); } catch { parsedBody = rawBody; }
      }
      const candidates = fixtures.filter((f) => {
        if (f.httpMethod !== req.method || f.path !== reqUrl.pathname) return false;
        if (f.graphqlOperationName && parsedBody && typeof parsedBody === 'object') {
          return parsedBody.operationName === f.graphqlOperationName;
        }
        return true;
      });
      const match =
        candidates.find((f) => {
          const fEntries = Object.entries(f.query || {});
          const rEntries = [...reqUrl.searchParams.entries()];
          if (fEntries.length !== rEntries.length) return false;
          return fEntries.every(([k, v]) => reqUrl.searchParams.get(k) === v);
        }) || candidates[0];
      if (!match) {
        res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'No matching replay fixture' }));
        return;
      }
      const headers = { 'content-type': 'application/json', connection: 'close' };
      res.writeHead(match.responseStatus, headers);
      res.end(match.responseBody !== undefined ? JSON.stringify(match.responseBody) : '');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = \`http://127.0.0.1:\${address.port}\`;

  try {
    const client = new ${model.clientName}({
      baseUrl,
      token: 'replay-demo-token',
      apiKey: 'replay-demo-key',
      cookie: 'session=replay-demo',
      csrfToken: 'replay-demo-csrf',
      maxRetries: 0,
    });

    for (const fix of fixtures) {
      const input = invocationInputs[fix.id] || {};
      if (fix.responseStatus >= 400) {
        await assert.rejects(
          () => client[fix.methodName](input),
          (err) => err instanceof HarforgeApiError && err.status === fix.responseStatus
        );
      } else {
        const result = await client[fix.methodName](input);
        if (fix.responseBody !== undefined) {
          assert.deepEqual(result, fix.responseBody);
        }
      }
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
`;
}
