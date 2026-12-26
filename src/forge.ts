import fs from 'node:fs';
import path from 'node:path';
import { analyzeTraffic } from './analyzer.js';
import { generateOpenApiSpec } from './generators/openapi.js';
import { generateContractTestScript } from './generators/replay.js';
import { generateGeneratedSkillMd } from './generators/skill.js';
import {
  generateEsmClient,
  generateTypeScriptClient,
  generateTypesFile,
} from './generators/ts-client.js';
import { loadInputs } from './parsers/auto.js';
import type { ApiModel, ForgeOptions, GeneratedFiles } from './types.js';

/**
 * Runs the full reverse-engineering analysis pipeline on one or more input paths
 * (`.har`, `.curl`, `.ndjson`, and optional frontend `.js`/`.ts` bundles).
 */
export function buildApiModelFromPaths(options: ForgeOptions): ApiModel {
  const loaded = loadInputs(options.inputs, options.bundleInputs ?? []);
  return analyzeTraffic(loaded.exchanges, {
    ...(options.clientName ? { clientName: options.clientName } : {}),
    ...(options.baseUrl ? { baseUrlOverride: options.baseUrl } : {}),
    ...(options.includeHtml !== undefined ? { includeHtml: options.includeHtml } : {}),
    rawFileBytes: loaded.rawFileBytes,
    staticCandidates: loaded.staticCandidates,
  });
}

/**
 * Writes `openapi.json`, `types.ts`, `client.ts`, `client.mjs`, `SKILL.md`,
 * `fixtures.json`, and `client.contract.test.mjs` to `outDir`.
 */
export function writeGeneratedArtifacts(model: ApiModel, outDir: string): GeneratedFiles {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });

  const openApi = generateOpenApiSpec(model);
  const typesTs = generateTypesFile(model);
  const clientTs = generateTypeScriptClient(model);
  const clientMjs = generateEsmClient(model);
  const skillMd = generateGeneratedSkillMd(model);
  const fixturesJson = JSON.stringify(model.fixtures, null, 2) + '\n';
  const contractTestMjs = generateContractTestScript(model);
  const modelJson = JSON.stringify(model, null, 2) + '\n';

  const entries: Array<[string, string]> = [
    ['openapi.json', JSON.stringify(openApi, null, 2) + '\n'],
    ['types.ts', typesTs],
    ['client.ts', clientTs],
    ['client.mjs', clientMjs],
    ['SKILL.md', skillMd],
    ['fixtures.json', fixturesJson],
    ['client.contract.test.mjs', contractTestMjs],
    ['harforge-model.json', modelJson],
  ];

  const writtenFiles: string[] = [];
  for (const [name, content] of entries) {
    const filePath = path.join(resolvedOut, name);
    fs.writeFileSync(filePath, content, 'utf8');
    writtenFiles.push(filePath);
  }

  return {
    outDir: resolvedOut,
    files: writtenFiles,
  };
}
