import fs from 'node:fs';
import path from 'node:path';
import { buildApiModelFromPaths } from './forge.js';
import type { ApiDriftItem, ApiModel, DiffReport, EndpointSpec, TypeNode } from './types.js';

function jsonSchemaToTypeNode(
  schema: unknown,
  components: Record<string, unknown>,
  seenRefs = new Set<string>()
): TypeNode {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { kind: 'unknown' };
  }
  const obj = schema as Record<string, unknown>;
  if (typeof obj.$ref === 'string' && obj.$ref.startsWith('#/components/schemas/')) {
    const name = obj.$ref.slice('#/components/schemas/'.length);
    if (seenRefs.has(name)) return { kind: 'unknown' };
    seenRefs.add(name);
    return jsonSchemaToTypeNode(components[name], components, seenRefs);
  }

  if (Array.isArray(obj.anyOf)) {
    return {
      kind: 'union',
      variants: obj.anyOf.map((v) => jsonSchemaToTypeNode(v, components, new Set(seenRefs))),
    };
  }
  if (Array.isArray(obj.oneOf)) {
    return {
      kind: 'union',
      variants: obj.oneOf.map((v) => jsonSchemaToTypeNode(v, components, new Set(seenRefs))),
    };
  }

  const rawType = Array.isArray(obj.type)
    ? obj.type.find((t) => t !== 'null') || 'null'
    : obj.type;

  if (rawType === 'null') return { kind: 'null' };
  if (rawType === 'boolean') return { kind: 'boolean' };
  if (rawType === 'integer') return { kind: 'integer' };
  if (rawType === 'number') return { kind: 'number' };
  if (rawType === 'string') {
    const enumVals = Array.isArray(obj.enum)
      ? obj.enum.filter((v): v is string => typeof v === 'string')
      : undefined;
    return {
      kind: 'string',
      ...(enumVals && enumVals.length > 0 ? { enumValues: enumVals } : {}),
    };
  }
  if (rawType === 'array') {
    return {
      kind: 'array',
      items: jsonSchemaToTypeNode(obj.items, components, new Set(seenRefs)),
    };
  }
  if (rawType === 'object' || (obj.properties && typeof obj.properties === 'object')) {
    const propsRaw = (obj.properties as Record<string, unknown> | undefined) ?? {};
    const requiredSet = new Set(
      Array.isArray(obj.required) ? obj.required.map(String) : []
    );
    const properties: Record<string, { schema: TypeNode; required: boolean; nullable: boolean }> = {};
    for (const [key, propVal] of Object.entries(propsRaw)) {
      const propObj = propVal && typeof propVal === 'object' ? (propVal as Record<string, unknown>) : {};
      const nullable = Array.isArray(propObj.type) && propObj.type.includes('null');
      properties[key] = {
        schema: jsonSchemaToTypeNode(propVal, components, new Set(seenRefs)),
        required: requiredSet.has(key),
        nullable,
      };
    }
    return { kind: 'object', properties };
  }

  return { kind: 'unknown' };
}

function openApiFileToApiModel(filePath: string): ApiModel {
  const doc = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
    info?: { title?: string };
    servers?: Array<{ url?: string }>;
    paths?: Record<string, Record<string, Record<string, unknown>>>;
    components?: {
      schemas?: Record<string, unknown>;
      securitySchemes?: Record<string, Record<string, unknown>>;
    };
  };

  const components = doc.components?.schemas ?? {};
  const baseUrl = doc.servers?.[0]?.url || 'https://api.example.com';
  const endpoints: EndpointSpec[] = [];
  let idx = 1;

  for (const [routePath, methods] of Object.entries(doc.paths ?? {})) {
    for (const [method, op] of Object.entries(methods)) {
      if (!op || typeof op !== 'object') continue;
      const upper = method.toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(upper)) continue;

      const reqContent = (op.requestBody as { content?: Record<string, { schema?: unknown }> } | undefined)?.content;
      const reqSchemaRaw = reqContent ? Object.values(reqContent)[0]?.schema : undefined;
      const requestBodySchema = reqSchemaRaw
        ? jsonSchemaToTypeNode(reqSchemaRaw, components)
        : undefined;

      const responses: EndpointSpec['responses'] = {};
      const rawRes = (op.responses as Record<string, { content?: Record<string, { schema?: unknown }> }> | undefined) ?? {};
      for (const [statusStr, resObj] of Object.entries(rawRes)) {
        const status = Number.parseInt(statusStr, 10);
        if (Number.isNaN(status)) continue;
        const schemaRaw = resObj.content ? Object.values(resObj.content)[0]?.schema : undefined;
        responses[status] = {
          status,
          sampleCount: 1,
          ...(schemaRaw ? { schema: jsonSchemaToTypeNode(schemaRaw, components) } : {}),
        };
      }

      const secList = Array.isArray(op.security)
        ? (op.security as Array<Record<string, unknown>>).flatMap((s) => Object.keys(s))
        : [];

      endpoints.push({
        id: `ep_${idx++}`,
        methodName: String(op.operationId || `${method}_${routePath}`),
        httpMethod: upper,
        baseUrl,
        pathTemplate: routePath,
        summary: String(op.summary || `${upper} ${routePath}`),
        pathParams: [],
        queryParams: [],
        requestHeaders: [],
        responses,
        authSchemeIds: secList.sort(),
        sampleCount: 1,
        matchedStaticSources: [],
        ...(requestBodySchema ? { requestBodySchema } : {}),
      });
    }
  }

  return {
    clientName: doc.info?.title || 'OpenApiSpec',
    generatedAt: new Date().toISOString(),
    baseUrls: [baseUrl],
    primaryBaseUrl: baseUrl,
    authSchemes: [],
    flowDependencies: [],
    rateLimits: { headersObserved: [], observed429: false },
    endpoints,
    fixtures: [],
    redactions: [],
    stats: {
      rawExchanges: endpoints.length,
      keptApiExchanges: endpoints.length,
      droppedExchanges: 0,
      droppedByReason: {},
      rawBytes: 0,
      distilledBytes: 0,
      reductionPercent: 0,
      estimatedRawTokens: 0,
      estimatedDistilledTokens: 0,
      tokenSavingsPercent: 0,
    },
    bundleCoverage: {
      staticCandidates: [],
      observedCount: 0,
      unexercisedStatic: [],
      dynamicOnlyEndpoints: [],
    },
    warnings: [],
  };
}

/**
 * Loads an `ApiModel` from an OpenAPI JSON file, a `harforge-model.json` file,
 * or a raw traffic capture file (`.har`, `.curl`, `.ndjson`).
 */
export function loadModelForDiff(targetPath: string): ApiModel {
  const resolved = path.resolve(targetPath);
  if (resolved.endsWith('.json')) {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')) as Record<string, unknown>;
    if (typeof parsed.openapi === 'string' && parsed.paths) {
      return openApiFileToApiModel(resolved);
    }
    if (Array.isArray(parsed.endpoints) && typeof parsed.clientName === 'string') {
      return parsed as unknown as ApiModel;
    }
  }
  return buildApiModelFromPaths({ inputs: [resolved] });
}

function endpointKey(ep: EndpointSpec): string {
  const normalizedPath = ep.pathTemplate.replace(/\{[^}]+\}/g, '{param}');
  if (ep.graphql) {
    return `${ep.httpMethod} ${normalizedPath} [${ep.graphql.operationName}]`;
  }
  return `${ep.httpMethod} ${normalizedPath}`;
}

function describeTypeKind(node: TypeNode): string {
  if (node.kind === 'union') {
    return node.variants.map((v) => v.kind).sort().join('|');
  }
  return node.kind;
}

function compareSchemas(
  base: TypeNode | undefined,
  head: TypeNode | undefined,
  direction: 'request' | 'response',
  epKey: string,
  fieldPath: string,
  items: ApiDriftItem[]
): void {
  if (!base && !head) return;
  if (!base || !head) return;

  if (base.kind !== head.kind) {
    const allowedNumericWidening =
      (base.kind === 'integer' && head.kind === 'number') ||
      (base.kind === 'number' && head.kind === 'integer');
    if (!allowedNumericWidening) {
      items.push({
        severity: 'breaking',
        kind: direction === 'request' ? 'request-type-changed' : 'response-type-changed',
        endpointKey: epKey,
        detail: `${direction} ${fieldPath} type changed from ${describeTypeKind(base)} to ${describeTypeKind(head)}`,
      });
    }
    return;
  }

  if (base.kind === 'array' && head.kind === 'array') {
    compareSchemas(base.items, head.items, direction, epKey, `${fieldPath}[]`, items);
    return;
  }

  if (base.kind === 'object' && head.kind === 'object') {
    const keys = new Set([...Object.keys(base.properties), ...Object.keys(head.properties)]);
    for (const k of keys) {
      const bProp = base.properties[k];
      const hProp = head.properties[k];
      const nextPath = `${fieldPath}.${k}`;

      if (!bProp && hProp) {
        if (direction === 'request') {
          items.push({
            severity: hProp.required ? 'breaking' : 'non-breaking',
            kind: hProp.required ? 'request-field-added-required' : 'response-field-added',
            endpointKey: epKey,
            detail: `Request field ${nextPath} added (${hProp.required ? 'required' : 'optional'})`,
          });
        } else {
          items.push({
            severity: 'non-breaking',
            kind: 'response-field-added',
            endpointKey: epKey,
            detail: `Response field ${nextPath} added`,
          });
        }
        continue;
      }

      if (bProp && !hProp) {
        items.push({
          severity: direction === 'response' ? 'breaking' : 'non-breaking',
          kind: direction === 'response' ? 'response-field-removed' : 'request-field-removed',
          endpointKey: epKey,
          detail: `${direction === 'response' ? 'Response' : 'Request'} field ${nextPath} removed`,
        });
        continue;
      }

      if (bProp && hProp) {
        if (direction === 'request' && !bProp.required && hProp.required) {
          items.push({
            severity: 'breaking',
            kind: 'request-field-added-required',
            endpointKey: epKey,
            detail: `Request field ${nextPath} became required`,
          });
        }
        compareSchemas(bProp.schema, hProp.schema, direction, epKey, nextPath, items);
      }
    }
  }
}

/**
 * Computes breaking and non-breaking contract drift between two API models.
 */
export function diffApis(
  base: ApiModel,
  head: ApiModel,
  baseLabel = 'base',
  headLabel = 'head'
): DiffReport {
  const baseMap = new Map<string, EndpointSpec>();
  const headMap = new Map<string, EndpointSpec>();

  for (const ep of base.endpoints) baseMap.set(endpointKey(ep), ep);
  for (const ep of head.endpoints) headMap.set(endpointKey(ep), ep);

  const items: ApiDriftItem[] = [];

  for (const [key, bEp] of baseMap.entries()) {
    const hEp = headMap.get(key);
    if (!hEp) {
      items.push({
        severity: 'breaking',
        kind: 'endpoint-removed',
        endpointKey: key,
        detail: `Endpoint ${key} was removed`,
      });
      continue;
    }

    const baseAuth = bEp.authSchemeIds.join(',');
    const headAuth = hEp.authSchemeIds.join(',');
    if (baseAuth !== headAuth && hEp.authSchemeIds.length > bEp.authSchemeIds.length) {
      items.push({
        severity: 'breaking',
        kind: 'auth-changed',
        endpointKey: key,
        detail: `Auth requirements changed (${baseAuth || 'none'} -> ${headAuth})`,
      });
    }

    compareSchemas(bEp.requestBodySchema, hEp.requestBodySchema, 'request', key, '$', items);

    const bRes = bEp.responses[200] ?? bEp.responses[201] ?? Object.values(bEp.responses)[0];
    const hRes = hEp.responses[200] ?? hEp.responses[201] ?? Object.values(hEp.responses)[0];
    compareSchemas(bRes?.schema, hRes?.schema, 'response', key, '$', items);
  }

  for (const key of headMap.keys()) {
    if (!baseMap.has(key)) {
      items.push({
        severity: 'non-breaking',
        kind: 'endpoint-added',
        endpointKey: key,
        detail: `New endpoint ${key} added`,
      });
    }
  }

  return {
    baseLabel,
    headLabel,
    breakingCount: items.filter((i) => i.severity === 'breaking').length,
    nonBreakingCount: items.filter((i) => i.severity === 'non-breaking').length,
    items,
  };
}
