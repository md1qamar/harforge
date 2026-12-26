import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildApiModelFromPaths, diffApis, writeGeneratedArtifacts } from '../src/index.js';

const CLI_PATH = path.resolve(process.cwd(), 'dist/src/cli.js');
const CLI_FALLBACK = path.resolve(process.cwd(), 'dist/cli.js');

function resolveCliPath(): string {
  return fs.existsSync(CLI_FALLBACK) ? CLI_FALLBACK : CLI_PATH;
}

test('diffApis detects breaking removals, required request additions, and non-breaking extensions', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harforge-diff-'));
  const v1Path = path.join(tempRoot, 'v1.ndjson');
  const v2Path = path.join(tempRoot, 'v2.ndjson');

  fs.writeFileSync(
    v1Path,
    [
      JSON.stringify({
        method: 'POST',
        url: 'https://api.example.com/v1/items',
        requestBody: { title: 'Book' },
        responseStatus: 201,
        responseBody: { id: 1, title: 'Book', legacyTag: 'x' },
      }),
      JSON.stringify({
        method: 'DELETE',
        url: 'https://api.example.com/v1/items/1',
        responseStatus: 204,
      }),
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    v2Path,
    [
      JSON.stringify({
        method: 'POST',
        url: 'https://api.example.com/v1/items',
        requestBody: { title: 'Book', category: 'books' },
        responseStatus: 201,
        responseBody: { id: 1, title: 'Book', slug: 'book' },
      }),
      JSON.stringify({
        method: 'GET',
        url: 'https://api.example.com/v1/health',
        responseStatus: 200,
        responseBody: { ok: true },
      }),
    ].join('\n'),
    'utf8'
  );

  try {
    const baseModel = buildApiModelFromPaths({ inputs: [v1Path] });
    const headModel = buildApiModelFromPaths({ inputs: [v2Path] });
    const report = diffApis(baseModel, headModel, 'v1', 'v2');

    assert.ok(report.breakingCount >= 3);
    assert.ok(report.nonBreakingCount >= 2);
    assert.ok(report.items.some((i) => i.kind === 'endpoint-removed'));
    assert.ok(report.items.some((i) => i.kind === 'request-field-added-required'));
    assert.ok(report.items.some((i) => i.kind === 'response-field-removed'));
    assert.ok(report.items.some((i) => i.kind === 'endpoint-added'));
    assert.ok(report.items.some((i) => i.kind === 'response-field-added'));

    // Also verify CLI diff --fail-on-breaking exits 1 when OpenAPI spec differs from v2 trace
    const specDir = path.join(tempRoot, 'v1-sdk');
    writeGeneratedArtifacts(baseModel, specDir);
    const cli = resolveCliPath();

    const diffRes = spawnSync(
      process.execPath,
      [cli, 'diff', path.join(specDir, 'openapi.json'), v2Path, '--fail-on-breaking', '--format', 'json'],
      { encoding: 'utf8' }
    );
    assert.equal(diffRes.status, 1);
    const parsedDiff = JSON.parse(diffRes.stdout) as { breakingCount: number };
    assert.ok(parsedDiff.breakingCount >= 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('CLI demo, inspect, forge --verify, and verify commands run cleanly', () => {
  const cli = resolveCliPath();
  const demoOut = execFileSync(process.execPath, [cli, 'demo'], { encoding: 'utf8' });
  assert.match(demoOut, /harforge Demo/);
  assert.match(demoOut, /Verification: PASS/);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harforge-cli-'));
  const curlPath = path.join(tempRoot, 'calls.curl');
  const sdkOut = path.join(tempRoot, 'sdk');
  fs.writeFileSync(
    curlPath,
    `curl -X POST https://api.cli-test.dev/v1/tasks --json '{"title":"Ship release"}'`,
    'utf8'
  );

  try {
    const inspectHtml = execFileSync(
      process.execPath,
      [cli, 'inspect', curlPath, '--format', 'html'],
      { encoding: 'utf8' }
    );
    assert.match(inspectHtml, /<!doctype html>/i);
    assert.match(inspectHtml, /createTasks/);

    const forgeOut = execFileSync(
      process.execPath,
      [cli, 'forge', curlPath, '--out', sdkOut, '--verify'],
      { encoding: 'utf8' }
    );
    assert.match(forgeOut, /Verification: PASS/);

    const verifyJson = execFileSync(
      process.execPath,
      [cli, 'verify', sdkOut, '--format', 'json'],
      { encoding: 'utf8' }
    );
    const verifyParsed = JSON.parse(verifyJson) as { passed: boolean; totalFixtures: number };
    assert.equal(verifyParsed.passed, true);
    assert.equal(verifyParsed.totalFixtures, 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
