import type { ApiModel } from '../types.js';

/**
 * Generates an agent-ready `SKILL.md` describing the reverse-engineered API,
 * required environment credentials, token flow dependencies, and client methods.
 */
export function generateGeneratedSkillMd(model: ApiModel): string {
  const slugName = model.clientName
    .replace(/Client$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase();

  const lines: string[] = [
    '---',
    `name: ${slugName}-api`,
    `description: Call the reverse-engineered ${model.clientName} API (${model.endpoints.length} endpoints on ${model.primaryBaseUrl}) using the generated zero-dependency TypeScript/ESM SDK without re-reading raw HAR traces.`,
    '---',
    '',
    `# ${model.clientName} API Skill`,
    '',
    `Base URL: \`${model.primaryBaseUrl}\``,
    '',
    `Distilled from ${model.stats.rawExchanges} raw HTTP entries down to ${model.endpoints.length} typed operations (${model.stats.reductionPercent}% size reduction, ~${model.stats.estimatedRawTokens} -> ~${model.stats.estimatedDistilledTokens} tokens).`,
    '',
  ];

  if (model.authSchemes.length > 0) {
    lines.push('## Authentication & Credentials');
    lines.push('');
    lines.push('Configure credentials via environment variables or `ClientConfig` (never hardcode secrets):');
    lines.push('');
    for (const scheme of model.authSchemes) {
      lines.push(`- \`${scheme.envVarName}\` (${scheme.type}${scheme.headerOrParamName ? `, \`${scheme.headerOrParamName}\`` : ''}): ${scheme.description}`);
    }
    lines.push('');
  }

  if (model.flowDependencies.length > 0) {
    lines.push('## Required Auth / CSRF Flow Order');
    lines.push('');
    for (const edge of model.flowDependencies) {
      lines.push(
        `- Call \`${edge.fromOperation}()\` first to obtain \`${edge.tokenKind}\` (${edge.sourceLocation}) before calling \`${edge.toOperation}()\` (${edge.targetLocation}).`
      );
    }
    lines.push('');
  }

  lines.push('## Endpoints');
  lines.push('');
  lines.push('| Method | Path / Operation | SDK Method | Auth |');
  lines.push('| --- | --- | --- | --- |');
  for (const ep of model.endpoints) {
    const target = ep.graphql
      ? `${ep.pathTemplate} (${ep.graphql.operationType} ${ep.graphql.operationName})`
      : ep.pathTemplate;
    const auth = ep.authSchemeIds.length > 0 ? ep.authSchemeIds.join(', ') : 'none';
    lines.push(`| \`${ep.httpMethod}\` | \`${target}\` | \`${ep.methodName}()\` | ${auth} |`);
  }
  lines.push('');

  if (model.bundleCoverage.unexercisedStatic.length > 0) {
    lines.push('## Unexercised Static Endpoints (Discovered in JS/TS Bundle)');
    lines.push('');
    for (const cand of model.bundleCoverage.unexercisedStatic) {
      lines.push(
        `- \`${cand.method} ${cand.pathPattern}\` (${cand.sourceFile}:${cand.line}, via \`${cand.callKind}\`)`
      );
    }
    lines.push('');
  }

  lines.push('## Quick Usage');
  lines.push('');
  lines.push('```js');
  lines.push(`import { ${model.clientName} } from './client.mjs';`);
  lines.push('');
  lines.push(`const api = new ${model.clientName}({`);
  lines.push('  baseUrl: process.env.API_BASE_URL,');
  lines.push('  token: process.env.API_TOKEN,');
  lines.push('});');
  if (model.endpoints[0]) {
    const first = model.endpoints[0];
    lines.push(`// Example: ${first.summary}`);
    lines.push(`const result = await api.${first.methodName}(/* ... */);`);
    lines.push('console.log(result);');
  }
  lines.push('```');
  lines.push('');

  return lines.join('\n');
}
