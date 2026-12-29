<p align="center">
  <img src="./docs/images/hero-banner.png" alt="harforge — Zero-LLM API Reverse-Engineering Compiler" width="100%" />
</p>

<p align="center">
  <strong>Compile noisy browser HAR captures, cURL logs, NDJSON fetch traces, and frontend JS/TS bundles into typed TypeScript SDKs, OpenAPI 3.1 specs, agent <code>SKILL.md</code> skills, and offline contract replay suites.</strong>
</p>

<p align="center">
  <a href="https://github.com/md1qamar/harforge/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/md1qamar/harforge/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat-square" alt="License: MIT" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-16a34a?style=flat-square" alt="Node.js >= 20" /></a>
  <a href="#generated-artifacts"><img src="https://img.shields.io/badge/OpenAPI-3.1.0-0284c7?style=flat-square" alt="OpenAPI 3.1.0" /></a>
  <a href="./SKILL.md"><img src="https://img.shields.io/badge/Agent_Skills-SKILL.md-111827?style=flat-square" alt="Agent Skills Standard" /></a>
  <a href="#architecture"><img src="https://img.shields.io/badge/runtime_deps-0_%C2%B7_0_paid_APIs-059669?style=flat-square" alt="Zero Runtime Deps, Zero Paid APIs" /></a>
</p>

<p align="center">
  <a href="#why-harforge">Why harforge?</a> ·
  <a href="#live-walkthrough">Live Demo</a> ·
  <a href="#interactive-html-report">HTML Report</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#flow-correlation--replay-gate">Flow &amp; Replay Gate</a> ·
  <a href="#quick-start--cli-reference">CLI Reference</a> ·
  <a href="#generated-artifacts">Artifacts</a> ·
  <a href="#programmatic-api">API</a>
</p>

---

## Why `harforge`?

When developers or AI coding agents (Claude Code, Codex, Cursor, Antigravity) reverse-engineer an undocumented backend from browser network captures, pasting raw `.har` or bundle files straight into an LLM context fails in five predictable ways:

<p align="center">
  <img src="./docs/images/har-vs-harforge.svg" alt="Raw HAR Capture vs harforge Distilled SDK Output" width="100%" />
</p>

| Failure Mode | Raw `.har` / Manual Reverse-Engineering | How `harforge` Solves It |
| --- | --- | --- |
| **Massive context bloat** | Dominated by `.js`/`.css`/font/image assets, `OPTIONS` preflights, analytics beacons (`google-analytics`, `sentry`, `segment`), and `sec-ch-*` headers | Drops noise & boilerplate deterministically (`76.2%` size reduction in the built-in demo) |
| **Credential & PII leaks** | Raw captures expose Bearer JWTs, session cookies, API keys, CSRF tokens, and login passwords | Masks secrets across headers, query params, cookies & JSON bodies while keeping JWT claim keys |
| **Route & GraphQL collisions** | `/v1/orders/ord_1004` fragments endpoints; distinct GraphQL ops collide on `POST /graphql` | Clusters dynamic path IDs (`/{orderId}`) & splits GraphQL ops by `operationName` |
| **Hidden auth handshakes** | `POST /v1/orders` fails without prior login `access_token` + `Set-Cookie: XSRF-TOKEN` flow | SHA-256 token correlation builds exact producer -> consumer dependency edges |
| **Unexercised frontend routes** | Dynamic traffic misses routes sitting dormant in the frontend JS/TS bundle | Lexically extracts `fetch()`, `axios`, `XHR` & GraphQL calls and flags unvisited paths |

**100% local execution. Zero runtime dependencies. Zero LLM calls or paid API keys required.**

---

## Live Walkthrough

Run the built-in zero-config demo (`node dist/cli.js demo`) to distill a multi-step e-commerce HAR + JS bundle, redact 9 credentials, verify the OpenAPI 3.1 spec + strict TypeScript compilation, and replay 6 fixtures against a local loopback server:

<p align="center">
  <img src="./docs/images/cli-demo.gif" alt="harforge CLI Demo — Distill, Verify Offline Loopback Replay, and Diff Breaking Drift" width="100%" />
</p>

<details>
<summary><b>View verified terminal output from <code>node dist/cli.js demo</code></b></summary>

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

</details>

---

## Interactive HTML Report

Export a self-contained dark-mode API dashboard with `--format html` (`node dist/cli.js inspect capture.har --format html > report.html`) for instant visual endpoint, auth, and TypeScript response-shape review:

<p align="center">
  <img src="./docs/images/html-report-preview.png" alt="harforge Self-Contained Dark-Mode HTML Inspection Report" width="100%" />
</p>

---

## Architecture

<p align="center">
  <img src="./docs/images/pipeline-architecture.svg" alt="harforge Deterministic Zero-LLM Reverse-Engineering Pipeline" width="100%" />
</p>

Every run executes a deterministic four-stage compilation pipeline:

| Module | Responsibility |
| --- | --- |
| [`src/parsers/har.ts`](./src/parsers/har.ts), [`curl.ts`](./src/parsers/curl.ts), [`ndjson.ts`](./src/parsers/ndjson.ts), [`auto.ts`](./src/parsers/auto.ts) | Parses HAR 1.2 (including base64 bodies & form params), multi-line bash/PowerShell cURL (`--json`, `-G`, `-b`, `-u`), NDJSON/JSONL fetch traces, and auto-sniffs directories. |
| [`src/parsers/bundle.ts`](./src/parsers/bundle.ts) | Comment-aware lexical JS/TS scanner extracting static `fetch()`, `axios`, `XMLHttpRequest`, and embedded GraphQL query/mutation operations. |
| [`src/filter.ts`](./src/filter.ts) & [`src/redact.ts`](./src/redact.ts) | Drops static assets, telemetry trackers, preflights, HTML navigations, and `sec-*` header boilerplate; redacts JWTs (retaining claim keys), cookies, API keys, CSRF tokens, and secret body fields. |
| [`src/schema.ts`](./src/schema.ts) & [`src/analyzer.ts`](./src/analyzer.ts) | Merges multi-sample JSON `TypeNode` ASTs (optionality, nullability, formats, string enums), clusters dynamic path segments, correlates SHA-256 token flow chains, and detects cursor/page/offset/`Link` pagination and `429` limits. |
| [`src/generators/openapi.ts`](./src/generators/openapi.ts), [`ts-client.ts`](./src/generators/ts-client.ts), [`skill.ts`](./src/generators/skill.ts), [`replay.ts`](./src/generators/replay.ts) | Emits OpenAPI 3.1.0, zero-dependency TypeScript/ESM clients with `Retry-After` backoff and `AsyncGenerator` paginators, agent `SKILL.md` docs, and standalone `node:test` replay suites. |
| [`src/verifier.ts`](./src/verifier.ts) & [`src/diff.ts`](./src/diff.ts) | Validates OpenAPI 3.1 `$ref` and parameter parity, runs `tsc --strict` on generated SDKs, executes ephemeral `node:http` replay tests, and detects breaking API drift across traces or specs. |
| [`src/reporters/formatters.ts`](./src/reporters/formatters.ts) & [`src/cli.ts`](./src/cli.ts) | Formats `text`, `json`, `markdown`, and `html` reports for `forge`, `inspect`, `verify`, `diff`, and `demo`. |

---

## Flow Correlation & Replay Gate

<p align="center">
  <img src="./docs/images/flow-and-verify.svg" alt="Auth/CSRF Token Flow Correlation, Bundle Coverage, and Offline Replay Gate" width="100%" />
</p>

### CI Breaking-Drift Gate

Catch silent upstream API breakages in pull requests or nightly captures by diffing a baseline `openapi.json` against fresh traffic:

```yaml
name: API Drift Gate

on: [pull_request]

jobs:
  harforge-diff:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm run build
      - run: node dist/cli.js diff ./docs/openapi.json ./captures/latest.har --fail-on-breaking --format markdown
```

---

## Quick Start & CLI Reference

### Install & Build

```bash
git clone https://github.com/md1qamar/harforge.git
cd harforge
npm install
npm run typecheck
npm test
```

### CLI Commands

```bash
# 1. Inspect noise reduction, endpoints, auth/CSRF flow, and bundle coverage
node dist/cli.js inspect capture.har --bundle ./src --format text

# 2. Forge typed SDK + OpenAPI 3.1 + SKILL.md + offline replay suite and verify immediately
node dist/cli.js forge capture.har requests.sh --bundle app.bundle.js --out ./generated-sdk --name AcmeClient --verify

# 3. Verify an existing generated SDK directory (OpenAPI + strict TS check + loopback HTTP replay)
node dist/cli.js verify ./generated-sdk --format json

# 4. Detect breaking API drift between an OpenAPI spec (or baseline trace) and a new capture
node dist/cli.js diff ./generated-sdk/openapi.json new-capture.har --fail-on-breaking

# 5. Run the self-contained offline demonstration
node dist/cli.js demo
```

| Flag | Commands | Description |
| --- | --- | --- |
| `--out <dir>` | `forge`, `demo` | Output directory for generated artifacts (default: `./harforge-sdk`). |
| `--name <ClientName>` | `forge`, `inspect` | Override generated TypeScript client class name (e.g., `AcmeClient`). |
| `--base-url <url>` | `forge`, `inspect` | Override primary server base URL. |
| `--bundle <path>` | `forge`, `inspect` | JS/TS file or directory to cross-reference static `fetch`/`axios`/`XHR`/GraphQL routes (repeatable). |
| `--include-html` | `forge`, `inspect` | Retain `text/html` document responses instead of filtering browser page loads. |
| `--verify` | `forge` | Run OpenAPI 3.1 validation, strict TS check, and local HTTP replay immediately after generation. |
| `--fail-on-breaking` | `diff` | Exit with code `1` if any breaking change (removed route, removed response field, new required request field, type change, tightened auth) is detected. |
| `--format <fmt>` | `forge`, `inspect`, `verify`, `diff` | Output format: `text`, `json`, `markdown`, or `html` (`forge`/`inspect`). |

---

## Generated Artifacts

Every `forge` run writes 8 self-contained files to `--out`:

| Artifact | Purpose |
| --- | --- |
| `openapi.json` | OpenAPI 3.1.0 specification with unified JSON Schemas, path/query parameters, `securitySchemes`, and GraphQL `oneOf` operation modeling. |
| `types.ts` | Strict TypeScript interfaces (`*Request`, `*Response`, `*PathParams`, `*QueryParams`, `ClientConfig`, `HarforgeApiError`). |
| `client.ts` | Zero-dependency `fetch`-based TypeScript SDK with env-backed credential injection, `Retry-After` backoff for `429`/`5xx`, and `paginate*()` `AsyncGenerator` helpers. |
| `client.mjs` | Directly runnable ESM client matching `client.ts` for zero-build Node.js usage. |
| `SKILL.md` | Agent-ready skill document detailing env vars, prerequisite login/CSRF flow order, endpoint inventory, and unexercised static bundle routes. |
| `fixtures.json` | Credential-redacted request/response fixtures with zero raw tokens or passwords. |
| `client.contract.test.mjs` | Standalone `node:test` replay suite running against an ephemeral local `node:http` server. |
| `harforge-model.json` | Full intermediate `ApiModel` JSON for downstream automation and spec diffing. |

---

## Programmatic API

```ts
import {
  buildApiModelFromPaths,
  diffApis,
  verifyGeneratedDir,
  writeGeneratedArtifacts,
} from 'harforge';

const model = buildApiModelFromPaths({
  inputs: ['./captures/session.har', './captures/extra.curl'],
  bundleInputs: ['./frontend/dist/app.js'],
  clientName: 'ShopClient',
});

const written = writeGeneratedArtifacts(model, './generated-sdk');
const verification = await verifyGeneratedDir(written.outDir);

if (!verification.passed) {
  throw new Error(`Verification failed: ${verification.typeScriptErrors.join(', ')}`);
}
```

### AI Coding Agent Skill

This repository follows the [Agent Skills Standard](./SKILL.md), enabling Claude Code, Codex CLI, Cursor, and Antigravity to distill network captures into typed SDKs without pasting megabytes of HAR JSON into context.

---

## License

[MIT](./LICENSE) — Copyright (c) 2026 [`md1qamar`](https://github.com/md1qamar).
