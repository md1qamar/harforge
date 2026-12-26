# harforge

**Zero-LLM API reverse-engineering compiler: turns noisy HAR captures, cURL commands, NDJSON fetch logs, and frontend JS/TS bundles into typed TypeScript SDKs, OpenAPI 3.1 specs, agent `SKILL.md` skills, and offline contract replay suites.**

100% local execution. Zero runtime dependencies. Zero paid API keys.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Agent Skills Standard](https://img.shields.io/badge/Agent_Skills-SKILL.md-black.svg)](./SKILL.md)
[![Zero Runtime Deps](https://img.shields.io/badge/runtime_deps-0-34d399.svg)](#architecture)

---

## Why `harforge`?

When developers or AI coding agents (Claude Code, Codex, Cursor, Antigravity) reverse-engineer an undocumented website or web-app backend from browser network captures, pasting raw `.har` or bundle files into an LLM context runs into five immediate failures:

1. **Massive context bloat** — Browser HAR captures are dominated by JS/CSS/font/image assets, CORS `OPTIONS` preflights, analytics beacons (`google-analytics`, `sentry`, `segment`, `datadog`), and boilerplate `sec-ch-ua` / `sec-fetch-*` headers.
2. **Credential & PII leaks** — Raw traces carry live Bearer JWTs, session cookies, API keys, CSRF tokens, and form passwords that must never enter generated SDKs, specs, or agent prompts.
3. **Fragmented concrete URLs & GraphQL collisions** — `/v1/orders/ord_1004` and `/v1/orders/ord_1005` appear as separate endpoints unless clustered into `/v1/orders/{orderId}`, while distinct GraphQL operations all collide on `POST /graphql`.
4. **Hidden auth & CSRF handshakes** — Calling `POST /v1/orders` fails unless you discover that `POST /v1/auth/login` first returns `access_token` and `Set-Cookie: XSRF-TOKEN` consumed via `Authorization` and `x-csrf-token`.
5. **Unexercised frontend routes** — Dynamic traffic misses endpoints that only exist in the app's JS/TS bundle (`fetch()`, `axios`, `XMLHttpRequest`, embedded GraphQL operations).

`harforge` solves all five deterministically with zero LLM calls, compiling raw captures into a minimal, strictly typed SDK, an OpenAPI 3.1.0 specification, an agent `SKILL.md`, and an offline HTTP replay test suite verified against sanitized fixtures.

---

## Quick Start

```bash
git clone https://github.com/md1qamar/harforge.git
cd harforge
npm install
npm run typecheck
npm test
```

### Run the Built-In Demo

```bash
node dist/cli.js demo
```

Verified output from `node dist/cli.js demo` (timing varies by machine):

```text
=== harforge Demo :: Zero-LLM API Reverse-Engineering ===
harforge :: ShopClient | Base: https://api.shop.example.com
Distillation: 9 raw -> 6 API calls (3 dropped: static-asset=1, analytics-tracker=1, preflight-options=1)
Compression: 11323 B -> 2698 B (76.2% reduction; ~2831 -> ~675 tokens)
Security: 2 auth scheme(s), 9 credential redaction(s), 5 flow edge(s)

Endpoints (5):
  POST   /v1/auth/login -> createAuthLogin() (samples=1)
  GET    /v1/orders -> listOrders() (samples=2 [bearerAuth] [paginated:cursor])
  POST   /v1/orders -> createOrders() (samples=1 [bearerAuth,csrf_xCsrfToken])
  GET    /v1/orders/{orderId} -> getOrdersByOrderId() (samples=1 [bearerAuth])
  POST   /graphql::GetProfile -> graphqlGetProfile() (samples=1 [bearerAuth])

Token Flow Dependencies:
  createAuthLogin() [Body:$.access_token] -> listOrders() [Header:authorization]
  createAuthLogin() [Body:$.access_token] -> createOrders() [Header:authorization]
  createAuthLogin() [Set-Cookie:XSRF-TOKEN] -> createOrders() [Header:x-csrf-token]
  createAuthLogin() [Body:$.access_token] -> getOrdersByOrderId() [Header:authorization]
  createAuthLogin() [Body:$.access_token] -> graphqlGetProfile() [Header:authorization]

Unexercised Bundle Endpoints (1):
  POST   /v1/orders/{orderId}/refund (frontend.js:7)

Verification: PASS | OpenAPI=valid | Fixtures=6/6 | TSCheck=clean (2366ms)

Generated 8 files: openapi.json, types.ts, client.ts, client.mjs, SKILL.md, fixtures.json, client.contract.test.mjs, harforge-model.json
```

---

## CLI Usage

```bash
# Inspect noise reduction, endpoints, auth/CSRF flow, and bundle coverage
node dist/cli.js inspect capture.har --bundle ./src --format text

# Forge typed SDK + OpenAPI 3.1 + SKILL.md + offline replay suite and verify immediately
node dist/cli.js forge capture.har requests.sh --bundle app.bundle.js --out ./generated-sdk --name AcmeClient --verify

# Verify an existing generated SDK directory (OpenAPI + strict TS check + loopback HTTP replay)
node dist/cli.js verify ./generated-sdk --format json

# Detect breaking API drift between an OpenAPI spec (or baseline trace) and a new capture
node dist/cli.js diff ./generated-sdk/openapi.json new-capture.har --fail-on-breaking
```

Supported output formats (`--format`): `text`, `json`, `markdown`, `html`.

---

## Generated Artifacts

Every `forge` run emits 8 self-contained files in `--out`:

- **`openapi.json`** — OpenAPI 3.1.0 specification with unified JSON Schemas, path/query params, security schemes, and GraphQL `oneOf` operation modeling.
- **`types.ts`** — Strict TypeScript interfaces (`Request`, `Response`, `PathParams`, `QueryParams`, `ClientConfig`, `HarforgeApiError`).
- **`client.ts`** — Zero-dependency `fetch`-based TypeScript client with environment-backed auth injection, `Retry-After` backoff for `429`/`5xx`, and `paginate*()` async generators.
- **`client.mjs`** — Directly runnable ESM client matching `client.ts` for zero-build Node usage.
- **`SKILL.md`** — Concise agent-ready API manual listing auth env vars, prerequisite login/CSRF call order, endpoint table, and unexercised static bundle routes.
- **`fixtures.json`** — Credential-redacted request/response fixtures.
- **`client.contract.test.mjs`** — Standalone `node:test` replay suite running against an ephemeral local `node:http` server.
- **`harforge-model.json`** — Full intermediate `ApiModel` JSON for downstream tooling and diffing.

---

## Architecture

| Module | Responsibility |
| --- | --- |
| `src/parsers/{har,curl,ndjson,bundle,auto}.ts` | Parses HAR 1.2 (including base64 & form params), multi-line bash/PowerShell cURL, NDJSON fetch logs, and lexical JS/TS bundle `fetch`/`axios`/`XHR`/GraphQL routes. |
| `src/filter.ts` & `src/redact.ts` | Strips static assets, telemetry trackers, preflights, HTML navigations, and browser header noise; redacts JWTs, Bearer/Basic auth, API keys, cookies, CSRF tokens, and secret fields. |
| `src/schema.ts` & `src/analyzer.ts` | Infers & merges multi-sample `TypeNode` ASTs (optionality, nullability, string formats, enums), clusters dynamic path IDs, splits GraphQL operations, correlates token producer->consumer chains, and detects pagination/rate limits. |
| `src/generators/{openapi,ts-client,skill,replay}.ts` | Compiles `ApiModel` into OpenAPI 3.1, strict TypeScript/ESM clients, `SKILL.md`, and offline replay contract tests. |
| `src/verifier.ts` & `src/diff.ts` | Validates OpenAPI refs/params, typechecks generated `client.ts` under strict TS flags, executes local loopback HTTP replay, and diffs API specs/captures for breaking drift. |
| `src/reporters/formatters.ts` & `src/cli.ts` | Renders `text`, `json`, `markdown`, and dark-mode `html` reports for `forge`, `inspect`, `verify`, `diff`, and `demo`. |

---

## License

[MIT](./LICENSE) — Copyright (c) 2026 `md1qamar`.
