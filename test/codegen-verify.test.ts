import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  buildApiModelFromPaths,
  verifyGeneratedDir,
  writeGeneratedArtifacts,
} from '../src/index.js';

test('forge + verify produces valid OpenAPI 3.1, strict TypeScript SDK, working pagination, and passing offline replay suite', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harforge-codegen-'));
  const outDir = path.join(tempRoot, 'generated-sdk');

  const har = {
    log: {
      version: '1.2',
      entries: [
        {
          request: {
            method: 'GET',
            url: 'https://api.widgets.test/v1/widgets?cursor=c0&limit=1',
            headers: [{ name: 'authorization', value: 'Bearer secret_tok_abc123456' }],
          },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ items: [{ id: 1, name: 'Bolt' }], nextCursor: 'c1' }),
            },
          },
        },
        {
          request: {
            method: 'POST',
            url: 'https://api.widgets.test/v1/widgets',
            headers: [
              { name: 'authorization', value: 'Bearer secret_tok_abc123456' },
              { name: 'content-type', value: 'application/json' },
            ],
            postData: {
              mimeType: 'application/json',
              text: JSON.stringify({ name: 'Nut', weight: 4.5 }),
            },
          },
          response: {
            status: 201,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ id: 2, name: 'Nut' }),
            },
          },
        },
        {
          request: {
            method: 'GET',
            url: 'https://api.widgets.test/v1/widgets/42',
            headers: [{ name: 'authorization', value: 'Bearer secret_tok_abc123456' }],
          },
          response: {
            status: 200,
            headers: [{ name: 'content-type', value: 'application/json' }],
            content: {
              mimeType: 'application/json',
              text: JSON.stringify({ id: 42, name: 'Gear' }),
            },
          },
        },
      ],
    },
  };

  const bundleJs = `
    export const fetchWidget = (widgetId) => fetch(\`https://api.widgets.test/v1/widgets/\${widgetId}\`);
    export const archiveWidget = (widgetId) => fetch(\`https://api.widgets.test/v1/widgets/\${widgetId}/archive\`, { method: 'POST' });
  `;

  const harPath = path.join(tempRoot, 'widgets.har');
  const bundlePath = path.join(tempRoot, 'widgets.js');
  fs.writeFileSync(harPath, JSON.stringify(har), 'utf8');
  fs.writeFileSync(bundlePath, bundleJs, 'utf8');

  try {
    const model = buildApiModelFromPaths({
      inputs: [harPath],
      bundleInputs: [bundlePath],
      clientName: 'WidgetsClient',
    });

    assert.equal(model.bundleCoverage.observedCount, 1);
    assert.equal(model.bundleCoverage.unexercisedStatic.length, 1);
    assert.equal(model.bundleCoverage.unexercisedStatic[0]?.pathPattern, '/v1/widgets/{widgetId}/archive');

    const written = writeGeneratedArtifacts(model, outDir);
    assert.ok(fs.existsSync(path.join(written.outDir, 'openapi.json')));
    assert.ok(fs.existsSync(path.join(written.outDir, 'types.ts')));
    assert.ok(fs.existsSync(path.join(written.outDir, 'client.ts')));
    assert.ok(fs.existsSync(path.join(written.outDir, 'client.mjs')));
    assert.ok(fs.existsSync(path.join(written.outDir, 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(written.outDir, 'fixtures.json')));
    assert.ok(fs.existsSync(path.join(written.outDir, 'client.contract.test.mjs')));

    // Verify secret never leaked into any generated file
    for (const file of written.files) {
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(!content.includes('secret_tok_abc123456'), `Leaked token in ${file}`);
    }

    const report = await verifyGeneratedDir(written.outDir);
    assert.equal(report.passed, true, JSON.stringify(report, null, 2));
    assert.equal(report.openApiValid, true);
    assert.equal(report.typeScriptSyntaxChecked, true);
    assert.deepEqual(report.typeScriptErrors, []);
    assert.equal(report.passedFixtures, 3);

    // Execute generated node:test contract file directly as a child process
    execFileSync(
      process.execPath,
      ['--test', path.join(written.outDir, 'client.contract.test.mjs')],
      { stdio: 'pipe' }
    );

    // Verify generated paginateListWidgets() async generator + 429 retry-after logic against live server
    let calls = 0;
    const server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/v1/widgets' && u.searchParams.get('cursor') === 'c0') {
        calls++;
        if (calls === 1) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
          res.end(JSON.stringify({ error: 'slow down' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [{ id: 1, name: 'Bolt' }], nextCursor: 'c1' }));
        return;
      }
      if (u.pathname === '/v1/widgets' && u.searchParams.get('cursor') === 'c1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [{ id: 2, name: 'Washer' }], nextCursor: null }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Bad address');

    try {
      const mod = (await import(pathToFileURL(path.join(written.outDir, 'client.mjs')).href)) as {
        WidgetsClient: new (cfg: Record<string, unknown>) => {
          paginateListWidgets: (arg: Record<string, unknown>) => AsyncGenerator<{ items: Array<{ id: number }> }>;
        };
      };
      const client = new mod.WidgetsClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        token: 'live-test-tok',
        maxRetries: 1,
      });

      const pages: number[] = [];
      for await (const page of client.paginateListWidgets({ query: { cursor: 'c0', limit: 1 } })) {
        pages.push(...page.items.map((item) => item.id));
      }
      assert.deepEqual(pages, [1, 2]);
      assert.equal(calls, 2);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
