---
name: harforge
description: Reverse-engineer browser HAR captures, cURL commands, NDJSON fetch traces, and frontend JS/TS bundles into typed TypeScript SDKs, OpenAPI 3.1 specs, agent SKILL.md docs, and offline replay contract suites with zero LLM calls.
---

# harforge Agent Skill

Use `harforge` whenever you need to turn noisy network captures (`.har`, `.curl`/`.sh`, `.ndjson`) or frontend JS/TS bundles into a clean, minimal, typed API client without flooding your context window with megabytes of static assets, tracking beacons, or raw credentials.

## Core Workflow

1. **Inspect traffic and measure noise/token reduction**
   ```bash
   node dist/cli.js inspect capture.har --bundle app.bundle.js
   ```
   - Drops static assets, analytics beacons (`google-analytics`, `sentry`, `segment`, etc.), `OPTIONS` preflights, and HTML document navigations.
   - Clusters concrete URLs (`/v1/orders/ord_1004` -> `/v1/orders/{orderId}`), splits GraphQL operations by `operationName`, detects JWT/Cookie/CSRF token handshakes, and surfaces unexercised endpoints discovered in frontend JS/TS bundles.

2. **Forge a typed TypeScript SDK, OpenAPI 3.1 spec, and offline replay suite**
   ```bash
   node dist/cli.js forge capture.har --bundle app.bundle.js --out ./generated-sdk --verify
   ```
   - Emits `openapi.json`, `types.ts`, `client.ts`, `client.mjs`, `SKILL.md`, `fixtures.json`, and `client.contract.test.mjs` with all captured secrets redacted.
   - Uses environment variables (`API_TOKEN`, `X_CSRF_TOKEN`, etc.) instead of hardcoded tokens.

3. **Verify generated SDKs offline against sanitized fixtures**
   ```bash
   node dist/cli.js verify ./generated-sdk
   ```
   - Validates OpenAPI 3.1 schema references, checks TypeScript strict compilation, and replays all captured endpoints through an ephemeral local loopback HTTP server.

4. **Detect breaking API drift between captures or OpenAPI specs**
   ```bash
   node dist/cli.js diff ./generated-sdk/openapi.json new-capture.har --fail-on-breaking
   ```

## Output Formats

- `--format text` (terminal summary)
- `--format json` (machine-readable `ApiModel` / `VerifyReport` / `DiffReport`)
- `--format markdown` (PR / doc tables)
- `--format html` (self-contained dark-mode API inspection report)
