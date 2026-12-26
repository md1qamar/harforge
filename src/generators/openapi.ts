import { typeNodeToJsonSchema } from '../schema.js';
import type { ApiModel, AuthSchemeSpec, EndpointSpec } from '../types.js';

function buildSecurityScheme(scheme: AuthSchemeSpec): Record<string, unknown> {
  switch (scheme.type) {
    case 'http-bearer':
      return {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: scheme.jwtClaimKeys ? 'JWT' : 'token',
        description: scheme.description,
      };
    case 'http-basic':
      return {
        type: 'http',
        scheme: 'basic',
        description: scheme.description,
      };
    case 'apiKey-header':
    case 'csrf-header':
      return {
        type: 'apiKey',
        in: 'header',
        name: scheme.headerOrParamName || 'x-api-key',
        description: scheme.description,
      };
    case 'apiKey-query':
      return {
        type: 'apiKey',
        in: 'query',
        name: scheme.headerOrParamName || 'api_key',
        description: scheme.description,
      };
    case 'cookie':
      return {
        type: 'apiKey',
        in: 'cookie',
        name: 'session',
        description: scheme.description,
      };
  }
}

function buildOperationObject(
  ep: EndpointSpec,
  schemas: Record<string, unknown>
): Record<string, unknown> {
  const parameters: Array<Record<string, unknown>> = [];

  for (const pp of ep.pathParams) {
    parameters.push({
      name: pp.name,
      in: 'path',
      required: true,
      schema:
        pp.inferredType === 'integer'
          ? { type: 'integer' }
          : pp.inferredType === 'uuid'
            ? { type: 'string', format: 'uuid' }
            : pp.inferredType === 'date'
              ? { type: 'string', format: 'date' }
              : { type: 'string' },
      ...(pp.examples[0] ? { example: pp.examples[0] } : {}),
    });
  }

  for (const qp of ep.queryParams) {
    parameters.push({
      name: qp.name,
      in: 'query',
      required: qp.required,
      schema: typeNodeToJsonSchema(qp.schema),
      ...(qp.examples[0] !== undefined ? { example: qp.examples[0] } : {}),
    });
  }

  const operation: Record<string, unknown> = {
    operationId: ep.methodName,
    summary: ep.summary,
    ...(parameters.length > 0 ? { parameters } : {}),
  };

  if (ep.authSchemeIds.length > 0) {
    operation.security = ep.authSchemeIds.map((id) => ({ [id]: [] }));
  }

  if (ep.requestBodySchema && ep.requestTypeName) {
    if (ep.graphql) {
      schemas[ep.requestTypeName] = {
        type: 'object',
        properties: {
          operationName: { type: 'string', enum: [ep.graphql.operationName] },
          query: { type: 'string' },
          variables: typeNodeToJsonSchema(ep.requestBodySchema),
        },
        required: ['query'],
      };
    } else {
      schemas[ep.requestTypeName] = typeNodeToJsonSchema(ep.requestBodySchema);
    }

    operation.requestBody = {
      required: true,
      content: {
        [ep.requestContentType || 'application/json']: {
          schema: { $ref: `#/components/schemas/${ep.requestTypeName}` },
        },
      },
    };
  } else if (ep.graphql) {
    const gqlReqName = `${ep.methodName.charAt(0).toUpperCase()}${ep.methodName.slice(1)}Request`;
    schemas[gqlReqName] = {
      type: 'object',
      properties: {
        operationName: { type: 'string', enum: [ep.graphql.operationName] },
        query: { type: 'string' },
      },
      required: ['query'],
    };
    operation.requestBody = {
      required: true,
      content: {
        'application/json': {
          schema: { $ref: `#/components/schemas/${gqlReqName}` },
        },
      },
    };
  }

  const responses: Record<string, unknown> = {};
  const statusEntries = Object.values(ep.responses);
  if (statusEntries.length === 0) {
    responses['200'] = { description: 'Observed response' };
  } else {
    for (const res of statusEntries) {
      const codeKey = String(res.status);
      if (res.schema && ep.responseTypeName && (res.status < 400 || statusEntries.length === 1)) {
        schemas[ep.responseTypeName] = typeNodeToJsonSchema(res.schema);
        responses[codeKey] = {
          description: `HTTP ${codeKey} response (${res.sampleCount} observed sample${res.sampleCount === 1 ? '' : 's'})`,
          content: {
            [res.contentType || 'application/json']: {
              schema: { $ref: `#/components/schemas/${ep.responseTypeName}` },
            },
          },
        };
      } else if (res.schema) {
        responses[codeKey] = {
          description: `HTTP ${codeKey} response`,
          content: {
            [res.contentType || 'application/json']: {
              schema: typeNodeToJsonSchema(res.schema),
            },
          },
        };
      } else {
        responses[codeKey] = { description: `HTTP ${codeKey} response` };
      }
    }
  }
  operation.responses = responses;

  if (ep.pagination) {
    operation['x-pagination'] = ep.pagination;
  }

  return operation;
}

/**
 * Generates a valid OpenAPI 3.1.0 specification object from an `ApiModel`.
 */
export function generateOpenApiSpec(model: ApiModel): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const schemas: Record<string, unknown> = {};
  const securitySchemes: Record<string, unknown> = {};

  for (const scheme of model.authSchemes) {
    securitySchemes[scheme.id] = buildSecurityScheme(scheme);
  }

  // Group GraphQL operations sharing the same path so OpenAPI path/method keys stay unique.
  const groupedGraphql = new Map<string, EndpointSpec[]>();
  const restEndpoints: EndpointSpec[] = [];

  for (const ep of model.endpoints) {
    if (ep.graphql) {
      const list = groupedGraphql.get(ep.pathTemplate) ?? [];
      list.push(ep);
      groupedGraphql.set(ep.pathTemplate, list);
    } else {
      restEndpoints.push(ep);
    }
  }

  for (const ep of restEndpoints) {
    const methodKey = ep.httpMethod.toLowerCase();
    const pathObj = paths[ep.pathTemplate] ?? {};
    pathObj[methodKey] = buildOperationObject(ep, schemas);
    paths[ep.pathTemplate] = pathObj;
  }

  for (const [gqlPath, ops] of groupedGraphql.entries()) {
    if (ops.length === 1) {
      const pathObj = paths[gqlPath] ?? {};
      pathObj.post = buildOperationObject(ops[0]!, schemas);
      paths[gqlPath] = pathObj;
    } else {
      const reqRefs: Array<{ $ref: string }> = [];
      const resRefs: Array<{ $ref: string }> = [];
      const opMeta: Array<{ operationId: string; operationName: string; operationType: string }> = [];
      const secSet = new Set<string>();

      for (const ep of ops) {
        const opObj = buildOperationObject(ep, schemas);
        const reqName = ep.requestTypeName || `${ep.methodName.charAt(0).toUpperCase()}${ep.methodName.slice(1)}Request`;
        if (schemas[reqName]) reqRefs.push({ $ref: `#/components/schemas/${reqName}` });
        if (ep.responseTypeName && schemas[ep.responseTypeName]) {
          resRefs.push({ $ref: `#/components/schemas/${ep.responseTypeName}` });
        }
        opMeta.push({
          operationId: ep.methodName,
          operationName: ep.graphql!.operationName,
          operationType: ep.graphql!.operationType,
        });
        for (const s of ep.authSchemeIds) secSet.add(s);
        void opObj;
      }

      const pathObj = paths[gqlPath] ?? {};
      pathObj.post = {
        operationId: 'executeGraphql',
        summary: `GraphQL endpoint (${ops.length} discovered operations)`,
        ...(secSet.size > 0 ? { security: [...secSet].map((id) => ({ [id]: [] })) } : {}),
        ...(reqRefs.length > 0
          ? {
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: reqRefs.length === 1 ? reqRefs[0] : { oneOf: reqRefs },
                  },
                },
              },
            }
          : {}),
        responses: {
          '200': {
            description: 'GraphQL JSON response',
            ...(resRefs.length > 0
              ? {
                  content: {
                    'application/json': {
                      schema: resRefs.length === 1 ? resRefs[0] : { oneOf: resRefs },
                    },
                  },
                }
              : {}),
          },
        },
        'x-graphql-operations': opMeta,
      };
      paths[gqlPath] = pathObj;
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: `${model.clientName} Reverse-Engineered API`,
      version: '0.1.0',
      description: `Zero-LLM reverse-engineered API specification generated by harforge (${model.endpoints.length} endpoints from ${model.stats.keptApiExchanges} API exchanges).`,
    },
    servers: (model.baseUrls.length > 0 ? model.baseUrls : [model.primaryBaseUrl]).map((url) => ({
      url,
    })),
    paths,
    components: {
      schemas,
      ...(Object.keys(securitySchemes).length > 0 ? { securitySchemes } : {}),
    },
  };
}
