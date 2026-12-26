export type InputFormat = 'auto' | 'har' | 'curl' | 'ndjson' | 'bundle' | 'openapi';

export type OutputFormat = 'text' | 'json' | 'markdown' | 'html';

export type DropReason =
  | 'static-asset'
  | 'analytics-tracker'
  | 'preflight-options'
  | 'html-document'
  | 'browser-internal';

export interface NameValuePair {
  name: string;
  value: string;
}

export interface RawHttpExchange {
  id: string;
  source: string;
  sourceKind: 'har' | 'curl' | 'ndjson';
  sequence: number;
  timestampMs?: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  query: NameValuePair[];
  requestBodyRaw?: string;
  requestContentType?: string;
  requestJson?: unknown;
  responseStatus?: number;
  responseStatusText?: string;
  responseHeaders: Record<string, string>;
  responseBodyRaw?: string;
  responseContentType?: string;
  responseJson?: unknown;
  durationMs?: number;
  rawByteLength: number;
}

export interface StaticEndpointCandidate {
  sourceFile: string;
  line: number;
  method: string;
  urlPattern: string;
  origin?: string;
  pathPattern: string;
  callKind: 'fetch' | 'axios' | 'xhr' | 'graphql';
  graphqlOperation?: string;
  confidence: 'high' | 'medium';
}

export interface FilteredExchange {
  exchange: RawHttpExchange;
  kept: boolean;
  dropReason?: DropReason;
}

export type RedactionKind =
  | 'bearer-jwt'
  | 'bearer-token'
  | 'api-key'
  | 'cookie-session'
  | 'basic-auth'
  | 'secret-field'
  | 'csrf-token';

export interface RedactionFinding {
  exchangeId: string;
  location: 'header' | 'query' | 'cookie' | 'body' | 'jwt';
  key: string;
  kind: RedactionKind;
  preview: string;
}

export interface ObjectPropertySchema {
  schema: TypeNode;
  required: boolean;
  nullable: boolean;
}

export type StringFormat = 'uuid' | 'date-time' | 'date' | 'email' | 'uri';

export type TypeNode =
  | { kind: 'null' }
  | { kind: 'boolean' }
  | { kind: 'integer'; format?: 'int64' | 'unix-ms' | 'unix-s' }
  | { kind: 'number' }
  | { kind: 'string'; format?: StringFormat; enumValues?: string[] }
  | { kind: 'array'; items: TypeNode; minItems?: number; maxItems?: number }
  | { kind: 'object'; properties: Record<string, ObjectPropertySchema> }
  | { kind: 'union'; variants: TypeNode[] }
  | { kind: 'unknown' };

export type PathParamKind =
  | 'uuid'
  | 'integer'
  | 'objectId'
  | 'ulid'
  | 'hex'
  | 'date'
  | 'prefixedId'
  | 'string';

export interface PathParameterSpec {
  name: string;
  inferredType: PathParamKind;
  examples: string[];
}

export interface QueryParameterSpec {
  name: string;
  required: boolean;
  schema: TypeNode;
  examples: string[];
}

export type AuthSchemeType =
  | 'http-bearer'
  | 'http-basic'
  | 'apiKey-header'
  | 'apiKey-query'
  | 'cookie'
  | 'csrf-header';

export interface AuthSchemeSpec {
  id: string;
  type: AuthSchemeType;
  headerOrParamName?: string;
  envVarName: string;
  jwtClaimKeys?: string[];
  description: string;
}

export interface FlowDependencyEdge {
  fromEndpointId: string;
  fromOperation: string;
  toEndpointId: string;
  toOperation: string;
  tokenKind: 'bearer' | 'csrf' | 'cookie' | 'api-key';
  sourceLocation: string;
  targetLocation: string;
}

export interface PaginationSpec {
  style: 'cursor' | 'page' | 'offset' | 'link-header';
  requestParam?: string;
  limitParam?: string;
  responseCursorPath?: string;
}

export interface RateLimitObservation {
  headersObserved: string[];
  observed429: boolean;
  limit?: number;
  retryAfterSeconds?: number;
}

export interface EndpointResponseSpec {
  status: number;
  contentType?: string;
  schema?: TypeNode;
  sampleCount: number;
}

export interface EndpointSpec {
  id: string;
  methodName: string;
  httpMethod: string;
  baseUrl: string;
  pathTemplate: string;
  graphql?: {
    operationType: 'query' | 'mutation' | 'subscription';
    operationName: string;
  };
  summary: string;
  pathParams: PathParameterSpec[];
  queryParams: QueryParameterSpec[];
  requestHeaders: string[];
  requestContentType?: string;
  requestBodySchema?: TypeNode;
  responses: Record<number, EndpointResponseSpec>;
  authSchemeIds: string[];
  pagination?: PaginationSpec;
  sampleCount: number;
  averageDurationMs?: number;
  matchedStaticSources: string[];
  requestTypeName?: string;
  responseTypeName?: string;
}

export interface ReplayFixture {
  id: string;
  endpointId: string;
  methodName: string;
  httpMethod: string;
  path: string;
  query: Record<string, string>;
  requestHeaders: Record<string, string>;
  requestBody?: unknown;
  graphqlOperationName?: string;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBody?: unknown;
}

export interface CompressionStats {
  rawExchanges: number;
  keptApiExchanges: number;
  droppedExchanges: number;
  droppedByReason: Record<string, number>;
  rawBytes: number;
  distilledBytes: number;
  reductionPercent: number;
  estimatedRawTokens: number;
  estimatedDistilledTokens: number;
  tokenSavingsPercent: number;
}

export interface BundleCoverage {
  staticCandidates: StaticEndpointCandidate[];
  observedCount: number;
  unexercisedStatic: StaticEndpointCandidate[];
  dynamicOnlyEndpoints: string[];
}

export interface ApiModel {
  clientName: string;
  generatedAt: string;
  baseUrls: string[];
  primaryBaseUrl: string;
  authSchemes: AuthSchemeSpec[];
  flowDependencies: FlowDependencyEdge[];
  rateLimits: RateLimitObservation;
  endpoints: EndpointSpec[];
  fixtures: ReplayFixture[];
  redactions: RedactionFinding[];
  stats: CompressionStats;
  bundleCoverage: BundleCoverage;
  warnings: string[];
}

export interface ForgeOptions {
  inputs: string[];
  bundleInputs?: string[];
  outDir?: string;
  clientName?: string;
  baseUrl?: string;
  includeHtml?: boolean;
  verify?: boolean;
}

export interface GeneratedFiles {
  outDir: string;
  files: string[];
}

export interface ReplayTestOutcome {
  fixtureId: string;
  methodName: string;
  httpMethod: string;
  path: string;
  expectedStatus: number;
  actualStatus: number;
  passed: boolean;
  error?: string;
}

export interface VerifyReport {
  targetDir: string;
  passed: boolean;
  openApiValid: boolean;
  openApiErrors: string[];
  typeScriptSyntaxChecked: boolean;
  typeScriptErrors: string[];
  totalFixtures: number;
  passedFixtures: number;
  outcomes: ReplayTestOutcome[];
  durationMs: number;
}

export type DriftSeverity = 'breaking' | 'non-breaking';

export interface ApiDriftItem {
  severity: DriftSeverity;
  kind:
    | 'endpoint-removed'
    | 'endpoint-added'
    | 'request-field-added-required'
    | 'request-field-removed'
    | 'request-type-changed'
    | 'response-field-removed'
    | 'response-field-added'
    | 'response-type-changed'
    | 'auth-changed';
  endpointKey: string;
  detail: string;
}

export interface DiffReport {
  baseLabel: string;
  headLabel: string;
  breakingCount: number;
  nonBreakingCount: number;
  items: ApiDriftItem[];
}
