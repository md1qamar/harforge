import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ReplayFixture, ReplayTestOutcome, VerifyReport } from './types.js';

interface OpenApiLike {
  openapi?: unknown;
  info?: { title?: unknown; version?: unknown };
  paths?: Record<string, Record<string, unknown>>;
  components?: {
    schemas?: Record<string, unknown>;
    securitySchemes?: Record<string, unknown>;
  };
}

/**
 * Validates structural integrity of a generated OpenAPI 3.x document.
 */
export function validateOpenApiSpec(doc: unknown): string[] {
  const errors: string[] = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return ['OpenAPI document must be a JSON object'];
  }
  const spec = doc as OpenApiLike;
  if (typeof spec.openapi !== 'string' || !/^3\.(?:0|1)\.\d+$/.test(spec.openapi)) {
    errors.push(`Invalid or missing openapi version: ${String(spec.openapi)}`);
  }
  if (!spec.info || typeof spec.info.title !== 'string' || typeof spec.info.version !== 'string') {
    errors.push('OpenAPI info.title and info.version are required');
  }
  if (!spec.paths || typeof spec.paths !== 'object') {
    errors.push('OpenAPI paths object is required');
    return errors;
  }

  const schemas = spec.components?.schemas ?? {};

  const checkRefs = (node: unknown, pointer: string): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => checkRefs(item, `${pointer}[${idx}]`));
      return;
    }
    const rec = node as Record<string, unknown>;
    if (typeof rec.$ref === 'string') {
      const prefix = '#/components/schemas/';
      if (rec.$ref.startsWith(prefix)) {
        const schemaName = rec.$ref.slice(prefix.length);
        if (!(schemaName in schemas)) {
          errors.push(`Broken $ref ${rec.$ref} at ${pointer}`);
        }
      }
    }
    for (const [k, v] of Object.entries(rec)) {
      checkRefs(v, `${pointer}.${k}`);
    }
  };

  for (const [routePath, pathItem] of Object.entries(spec.paths)) {
    if (!routePath.startsWith('/')) {
      errors.push(`Path key must start with '/': ${routePath}`);
    }
    const templateParams = [...routePath.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]!);
    for (const [method, opRaw] of Object.entries(pathItem)) {
      if (!opRaw || typeof opRaw !== 'object') continue;
      const op = opRaw as Record<string, unknown>;
      const declaredParams = Array.isArray(op.parameters)
        ? (op.parameters as Array<Record<string, unknown>>)
            .filter((p) => p.in === 'path')
            .map((p) => String(p.name))
        : [];
      for (const tp of templateParams) {
        if (!declaredParams.includes(tp)) {
          errors.push(`Missing path parameter declaration for {${tp}} in ${method.toUpperCase()} ${routePath}`);
        }
      }
      if (!op.responses || typeof op.responses !== 'object') {
        errors.push(`Missing responses in ${method.toUpperCase()} ${routePath}`);
      }
      checkRefs(op, `paths.${routePath}.${method}`);
    }
  }

  return errors;
}

function buildFixtureInput(
  fix: ReplayFixture,
  pathTemplate: string | undefined,
  pathParamKinds: Record<string, string>
): Record<string, unknown> {
  const input: Record<string, unknown> = {};

  if (pathTemplate && Object.keys(pathParamKinds).length > 0) {
    const segs = fix.path.split('/').filter(Boolean);
    const tmplSegs = pathTemplate.split('/').filter(Boolean);
    const pathMap: Record<string, string | number> = {};
    for (let i = 0; i < tmplSegs.length; i++) {
      const ts = tmplSegs[i]!;
      if (ts.startsWith('{') && ts.endsWith('}')) {
        const name = ts.slice(1, -1);
        const val = segs[i] ?? '';
        pathMap[name] = pathParamKinds[name] === 'integer' ? Number.parseInt(val, 10) : val;
      }
    }
    input.path = pathMap;
  }

  if (Object.keys(fix.query).length > 0) {
    const typed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fix.query)) {
      if (v === 'true') typed[k] = true;
      else if (v === 'false') typed[k] = false;
      else if (/^-?\d+$/.test(v)) typed[k] = Number.parseInt(v, 10);
      else typed[k] = v;
    }
    input.query = typed;
  }

  if (fix.requestBody !== undefined) {
    if (fix.graphqlOperationName && typeof fix.requestBody === 'object' && fix.requestBody !== null) {
      const vars = (fix.requestBody as Record<string, unknown>).variables;
      if (vars !== undefined) input.variables = vars;
    } else {
      input.body = fix.requestBody;
    }
  }

  return input;
}

function tryTypeCheckGeneratedTs(targetDir: string): { checked: boolean; errors: string[] } {
  const tscCandidates = [
    path.resolve(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'),
    path.resolve(targetDir, 'node_modules', 'typescript', 'bin', 'tsc'),
  ];
  const tscScript = tscCandidates.find((c) => fs.existsSync(c));
  if (!tscScript) {
    return { checked: false, errors: [] };
  }

  const res = spawnSync(
    process.execPath,
    [
      tscScript,
      '--noEmit',
      '--strict',
      '--exactOptionalPropertyTypes',
      '--noUncheckedIndexedAccess',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--skipLibCheck',
      path.join(targetDir, 'types.ts'),
      path.join(targetDir, 'client.ts'),
    ],
    { encoding: 'utf8', timeout: 30_000 }
  );

  if (res.status === 0) {
    return { checked: true, errors: [] };
  }
  const output = (res.stdout + '\n' + res.stderr).trim();
  return {
    checked: true,
    errors: output ? output.split(/\r?\n/).slice(0, 20) : ['tsc --noEmit failed'],
  };
}

/**
 * Verifies a generated artifact directory: checks OpenAPI 3.1 validity, optionally compiles
 * `types.ts` + `client.ts` with `tsc --noEmit --strict`, and runs an offline loopback
 * HTTP replay server against `fixtures.json` using the generated `client.mjs`.
 */
export async function verifyGeneratedDir(targetDir: string): Promise<VerifyReport> {
  const start = Date.now();
  const resolved = path.resolve(targetDir);

  const openApiPath = path.join(resolved, 'openapi.json');
  const fixturesPath = path.join(resolved, 'fixtures.json');
  const clientMjsPath = path.join(resolved, 'client.mjs');
  const modelPath = path.join(resolved, 'harforge-model.json');

  if (!fs.existsSync(openApiPath) || !fs.existsSync(fixturesPath) || !fs.existsSync(clientMjsPath)) {
    throw new Error(`Directory ${resolved} is missing openapi.json, fixtures.json, or client.mjs`);
  }

  const openApiRaw: unknown = JSON.parse(fs.readFileSync(openApiPath, 'utf8'));
  const openApiErrors = validateOpenApiSpec(openApiRaw);
  const fixtures = JSON.parse(fs.readFileSync(fixturesPath, 'utf8')) as ReplayFixture[];

  let clientName = '';
  const endpointLookup = new Map<string, { pathTemplate: string; paramKinds: Record<string, string> }>();
  if (fs.existsSync(modelPath)) {
    const model = JSON.parse(fs.readFileSync(modelPath, 'utf8')) as {
      clientName: string;
      endpoints: Array<{
        id: string;
        pathTemplate: string;
        pathParams: Array<{ name: string; inferredType: string }>;
      }>;
    };
    clientName = model.clientName;
    for (const ep of model.endpoints) {
      const paramKinds: Record<string, string> = {};
      for (const pp of ep.pathParams) paramKinds[pp.name] = pp.inferredType;
      endpointLookup.set(ep.id, { pathTemplate: ep.pathTemplate, paramKinds });
    }
  }

  const tsCheck = tryTypeCheckGeneratedTs(resolved);

  const outcomes: ReplayTestOutcome[] = [];
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let parsedBody: unknown;
      if (rawBody) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      const candidates = fixtures.filter((f) => {
        if (f.httpMethod !== req.method || f.path !== reqUrl.pathname) return false;
        if (f.graphqlOperationName && parsedBody && typeof parsedBody === 'object') {
          return (parsedBody as Record<string, unknown>).operationName === f.graphqlOperationName;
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
        res.end(JSON.stringify({ error: 'Fixture not found' }));
        return;
      }
      res.writeHead(match.responseStatus, { 'content-type': 'application/json', connection: 'close' });
      res.end(match.responseBody !== undefined ? JSON.stringify(match.responseBody) : '');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind ephemeral verification HTTP server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const modUrl = `${pathToFileURL(clientMjsPath).href}?t=${Date.now()}`;
    const mod = (await import(modUrl)) as Record<string, unknown>;
    const ClientCtor = (
      clientName && typeof mod[clientName] === 'function'
        ? mod[clientName]
        : Object.values(mod).find((v) => typeof v === 'function' && v.name !== 'HarforgeApiError')
    ) as new (cfg: Record<string, unknown>) => Record<string, (arg: unknown) => Promise<unknown>>;

    if (!ClientCtor) {
      throw new Error('Could not locate generated client class export in client.mjs');
    }

    const client = new ClientCtor({
      baseUrl,
      token: 'verify-token',
      apiKey: 'verify-key',
      cookie: 'session=verify',
      csrfToken: 'verify-csrf',
      maxRetries: 0,
    });

    for (const fix of fixtures) {
      const meta = endpointLookup.get(fix.endpointId);
      const arg = buildFixtureInput(fix, meta?.pathTemplate, meta?.paramKinds ?? {});
      try {
        const fn = client[fix.methodName];
        if (typeof fn !== 'function') {
          throw new Error(`Missing method ${fix.methodName} on generated client`);
        }
        const actualBody = await fn.call(client, arg);
        if (fix.responseStatus >= 400) {
          outcomes.push({
            fixtureId: fix.id,
            methodName: fix.methodName,
            httpMethod: fix.httpMethod,
            path: fix.path,
            expectedStatus: fix.responseStatus,
            actualStatus: 200,
            passed: false,
            error: `Expected HTTP ${fix.responseStatus} error, got 200`,
          });
        } else {
          const matchesBody =
            fix.responseBody === undefined ||
            JSON.stringify(actualBody) === JSON.stringify(fix.responseBody);
          outcomes.push({
            fixtureId: fix.id,
            methodName: fix.methodName,
            httpMethod: fix.httpMethod,
            path: fix.path,
            expectedStatus: fix.responseStatus,
            actualStatus: fix.responseStatus,
            passed: matchesBody,
            ...(matchesBody ? {} : { error: 'Response body mismatch against fixture' }),
          });
        }
      } catch (err) {
        const errStatus =
          err && typeof err === 'object' && 'status' in err
            ? Number((err as { status: unknown }).status)
            : 0;
        if (fix.responseStatus >= 400 && errStatus === fix.responseStatus) {
          outcomes.push({
            fixtureId: fix.id,
            methodName: fix.methodName,
            httpMethod: fix.httpMethod,
            path: fix.path,
            expectedStatus: fix.responseStatus,
            actualStatus: errStatus,
            passed: true,
          });
        } else {
          outcomes.push({
            fixtureId: fix.id,
            methodName: fix.methodName,
            httpMethod: fix.httpMethod,
            path: fix.path,
            expectedStatus: fix.responseStatus,
            actualStatus: errStatus,
            passed: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  const passedFixtures = outcomes.filter((o) => o.passed).length;
  const passed =
    openApiErrors.length === 0 &&
    tsCheck.errors.length === 0 &&
    passedFixtures === outcomes.length &&
    outcomes.length > 0;

  return {
    targetDir: resolved,
    passed,
    openApiValid: openApiErrors.length === 0,
    openApiErrors,
    typeScriptSyntaxChecked: tsCheck.checked,
    typeScriptErrors: tsCheck.errors,
    totalFixtures: outcomes.length,
    passedFixtures,
    outcomes,
    durationMs: Date.now() - start,
  };
}
