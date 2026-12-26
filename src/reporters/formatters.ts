import { typeNodeToTs } from '../schema.js';
import type { ApiModel, DiffReport, OutputFormat, VerifyReport } from '../types.js';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Formats an `ApiModel` inspection report as text, JSON, Markdown, or self-contained HTML.
 */
export function formatApiReport(
  model: ApiModel,
  format: OutputFormat,
  verifyReport?: VerifyReport
): string {
  if (format === 'json') {
    return JSON.stringify(verifyReport ? { model, verification: verifyReport } : model, null, 2);
  }

  if (format === 'markdown') {
    const lines: string[] = [
      `# ${model.clientName} Reverse-Engineered API`,
      '',
      `- **Base URL**: \`${model.primaryBaseUrl}\``,
      `- **Traffic Distillation**: ${model.stats.rawExchanges} raw entries -> ${model.stats.keptApiExchanges} API calls (${model.stats.reductionPercent}% size reduction, ~${model.stats.estimatedRawTokens} -> ~${model.stats.estimatedDistilledTokens} tokens)`,
      `- **Secrets Redacted**: ${model.redactions.length}`,
      `- **Endpoints Discovered**: ${model.endpoints.length}`,
      '',
      '| Method | Path / Operation | SDK Method | Auth | Samples |',
      '| --- | --- | --- | --- | --- |',
    ];
    for (const ep of model.endpoints) {
      const target = ep.graphql
        ? `${ep.pathTemplate} (${ep.graphql.operationName})`
        : ep.pathTemplate;
      lines.push(
        `| \`${ep.httpMethod}\` | \`${target}\` | \`${ep.methodName}()\` | ${ep.authSchemeIds.join(', ') || 'none'} | ${ep.sampleCount} |`
      );
    }
    if (model.flowDependencies.length > 0) {
      lines.push('', '## Flow Dependencies');
      for (const edge of model.flowDependencies) {
        lines.push(
          `- \`${edge.fromOperation}\` (${edge.sourceLocation}) -> \`${edge.toOperation}\` (${edge.targetLocation}) [${edge.tokenKind}]`
        );
      }
    }
    if (verifyReport) {
      lines.push(
        '',
        `## Verification: ${verifyReport.passed ? 'PASS' : 'FAIL'} (${verifyReport.passedFixtures}/${verifyReport.totalFixtures} fixtures)`
      );
    }
    return lines.join('\n');
  }

  if (format === 'html') {
    const rows = model.endpoints
      .map((ep) => {
        const resSchema =
          Object.values(ep.responses)[0]?.schema
            ? escapeHtml(typeNodeToTs(Object.values(ep.responses)[0]!.schema!))
            : 'unknown';
        return `<tr>
  <td><span class="badge">${escapeHtml(ep.httpMethod)}</span></td>
  <td><code>${escapeHtml(ep.pathTemplate)}${ep.graphql ? ` (${escapeHtml(ep.graphql.operationName)})` : ''}</code></td>
  <td><code>${escapeHtml(ep.methodName)}()</code></td>
  <td>${escapeHtml(ep.authSchemeIds.join(', ') || 'none')}</td>
  <td><pre>${resSchema}</pre></td>
</tr>`;
      })
      .join('\n');

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(model.clientName)} — harforge API Report</title>
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #0f172a; color: #e2e8f0; margin: 2rem; }
  h1, h2 { color: #38bdf8; }
  .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 1rem; margin: 1.5rem 0; }
  .card { background: #1e293b; padding: 1rem; border-radius: 8px; border: 1px solid #334155; }
  .val { font-size: 1.5rem; font-weight: 700; color: #34d399; }
  table { width: 100%; border-collapse: collapse; margin-top: 1rem; background: #1e293b; }
  th, td { border: 1px solid #334155; padding: 0.65rem; text-align: left; vertical-align: top; }
  th { background: #0f172a; }
  .badge { background: #0369a1; color: #fff; padding: 0.15rem 0.5rem; border-radius: 4px; font-weight: 600; font-size: 0.8rem; }
  pre { margin: 0; font-size: 0.8rem; white-space: pre-wrap; color: #cbd5e1; }
</style>
</head>
<body>
  <h1>${escapeHtml(model.clientName)} — Reverse-Engineered API</h1>
  <p>Base URL: <code>${escapeHtml(model.primaryBaseUrl)}</code></p>
  <div class="cards">
    <div class="card"><div>Endpoints</div><div class="val">${model.endpoints.length}</div></div>
    <div class="card"><div>Noise Dropped</div><div class="val">${model.stats.droppedExchanges}/${model.stats.rawExchanges}</div></div>
    <div class="card"><div>Size Reduction</div><div class="val">${model.stats.reductionPercent}%</div></div>
    <div class="card"><div>Secrets Redacted</div><div class="val">${model.redactions.length}</div></div>
  </div>
  <h2>Discovered Endpoints</h2>
  <table>
    <thead><tr><th>Method</th><th>Path / Operation</th><th>SDK Method</th><th>Auth</th><th>Response Shape</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</body>
</html>`;
  }

  // Default: concise human-readable text
  const droppedSummary = Object.entries(model.stats.droppedByReason)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
  const lines: string[] = [
    `harforge :: ${model.clientName} | Base: ${model.primaryBaseUrl}`,
    `Distillation: ${model.stats.rawExchanges} raw -> ${model.stats.keptApiExchanges} API calls (${model.stats.droppedExchanges} dropped${droppedSummary ? `: ${droppedSummary}` : ''})`,
    `Compression: ${model.stats.rawBytes} B -> ${model.stats.distilledBytes} B (${model.stats.reductionPercent}% reduction; ~${model.stats.estimatedRawTokens} -> ~${model.stats.estimatedDistilledTokens} tokens)`,
    `Security: ${model.authSchemes.length} auth scheme(s), ${model.redactions.length} credential redaction(s), ${model.flowDependencies.length} flow edge(s)`,
    '',
    `Endpoints (${model.endpoints.length}):`,
  ];

  for (const ep of model.endpoints) {
    const auth = ep.authSchemeIds.length > 0 ? ` [${ep.authSchemeIds.join(',')}]` : '';
    const pag = ep.pagination ? ` [paginated:${ep.pagination.style}]` : '';
    const target = ep.graphql ? `${ep.pathTemplate}::${ep.graphql.operationName}` : ep.pathTemplate;
    lines.push(
      `  ${ep.httpMethod.padEnd(6)} ${target} -> ${ep.methodName}() (samples=${ep.sampleCount}${auth}${pag})`
    );
  }

  if (model.flowDependencies.length > 0) {
    lines.push('', 'Token Flow Dependencies:');
    for (const edge of model.flowDependencies) {
      lines.push(
        `  ${edge.fromOperation}() [${edge.sourceLocation}] -> ${edge.toOperation}() [${edge.targetLocation}]`
      );
    }
  }

  if (model.bundleCoverage.unexercisedStatic.length > 0) {
    lines.push('', `Unexercised Bundle Endpoints (${model.bundleCoverage.unexercisedStatic.length}):`);
    for (const cand of model.bundleCoverage.unexercisedStatic) {
      lines.push(`  ${cand.method.padEnd(6)} ${cand.pathPattern} (${cand.sourceFile}:${cand.line})`);
    }
  }

  if (verifyReport) {
    lines.push(
      '',
      `Verification: ${verifyReport.passed ? 'PASS' : 'FAIL'} | OpenAPI=${verifyReport.openApiValid ? 'valid' : 'invalid'} | Fixtures=${verifyReport.passedFixtures}/${verifyReport.totalFixtures} | TSCheck=${verifyReport.typeScriptSyntaxChecked ? (verifyReport.typeScriptErrors.length === 0 ? 'clean' : 'errors') : 'skipped'} (${verifyReport.durationMs}ms)`
    );
  }

  return lines.join('\n');
}

export function formatVerifyReport(report: VerifyReport, format: OutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'markdown') {
    const rows = report.outcomes
      .map(
        (o) =>
          `| \`${o.httpMethod} ${o.path}\` | \`${o.methodName}()\` | ${o.expectedStatus} | ${o.actualStatus} | ${o.passed ? 'PASS' : `FAIL: ${o.error ?? ''}`} |`
      )
      .join('\n');
    return `# Verification Report (${report.passed ? 'PASS' : 'FAIL'})\n\n| Endpoint | Method | Expected | Actual | Result |\n| --- | --- | --- | --- | --- |\n${rows}`;
  }

  const lines = [
    `harforge verify :: ${report.passed ? 'PASS' : 'FAIL'} (${report.passedFixtures}/${report.totalFixtures} fixtures passed in ${report.durationMs}ms)`,
    `OpenAPI 3.1: ${report.openApiValid ? 'valid' : `invalid (${report.openApiErrors.join('; ')})`}`,
    `TypeScript strict check: ${report.typeScriptSyntaxChecked ? (report.typeScriptErrors.length === 0 ? 'PASS' : `FAIL (${report.typeScriptErrors[0]})`) : 'not run'}`,
  ];
  for (const out of report.outcomes) {
    lines.push(
      `  [${out.passed ? 'PASS' : 'FAIL'}] ${out.methodName}() -> ${out.httpMethod} ${out.path} (status ${out.actualStatus})${out.error ? ` :: ${out.error}` : ''}`
    );
  }
  return lines.join('\n');
}

export function formatDiffReport(report: DiffReport, format: OutputFormat): string {
  if (format === 'json') return JSON.stringify(report, null, 2);
  if (format === 'markdown') {
    const lines = [
      `# API Diff: ${report.baseLabel} -> ${report.headLabel}`,
      '',
      `- Breaking changes: **${report.breakingCount}**`,
      `- Non-breaking changes: **${report.nonBreakingCount}**`,
      '',
    ];
    for (const item of report.items) {
      lines.push(`- **${item.severity.toUpperCase()}** \`${item.endpointKey}\`: ${item.detail}`);
    }
    return lines.join('\n');
  }

  const lines = [
    `harforge diff :: ${report.baseLabel} -> ${report.headLabel} | breaking=${report.breakingCount}, non-breaking=${report.nonBreakingCount}`,
  ];
  if (report.items.length === 0) {
    lines.push('  No API contract drift detected.');
  } else {
    for (const item of report.items) {
      lines.push(`  [${item.severity.toUpperCase()}] ${item.endpointKey}: ${item.detail}`);
    }
  }
  return lines.join('\n');
}
