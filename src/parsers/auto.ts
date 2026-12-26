import fs from 'node:fs';
import path from 'node:path';
import type { RawHttpExchange, StaticEndpointCandidate } from '../types.js';
import { extractBundleEndpoints } from './bundle.js';
import { parseCurlContent } from './curl.js';
import { isHarDocument, parseHarContent } from './har.js';
import { parseNdjsonContent } from './ndjson.js';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'dist-test', 'build', '.next']);
const BUNDLE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx']);

export interface LoadedInputs {
  exchanges: RawHttpExchange[];
  staticCandidates: StaticEndpointCandidate[];
  rawFileBytes: number;
  sources: string[];
}

function collectFiles(inputs: string[]): string[] {
  const files: string[] = [];
  const walk = (target: string): void => {
    const stat = fs.statSync(target);
    if (stat.isFile()) {
      files.push(target);
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(target, entry.name));
      }
    }
  };

  for (const input of inputs) {
    const resolved = path.resolve(input);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Input path does not exist: ${input}`);
    }
    walk(resolved);
  }
  return files;
}

/**
 * Loads traffic captures (`.har`, `.curl`/`.sh`, `.ndjson`/`.jsonl`, JSON trace logs)
 * and optional JS/TS frontend source/bundle files.
 */
export function loadInputs(
  trafficInputs: string[],
  bundleInputs: string[] = []
): LoadedInputs {
  const exchanges: RawHttpExchange[] = [];
  const staticCandidates: StaticEndpointCandidate[] = [];
  const sources: string[] = [];
  let rawFileBytes = 0;

  const trafficFiles = collectFiles(trafficInputs);
  for (const filePath of trafficFiles) {
    const ext = path.extname(filePath).toLowerCase();
    const content = fs.readFileSync(filePath, 'utf8');
    const relLabel = path.basename(filePath);
    sources.push(filePath);

    if (BUNDLE_EXTENSIONS.has(ext)) {
      staticCandidates.push(...extractBundleEndpoints(content, relLabel));
      continue;
    }

    rawFileBytes += Buffer.byteLength(content, 'utf8');

    if (ext === '.har') {
      exchanges.push(...parseHarContent(content, relLabel, exchanges.length));
      continue;
    }

    if (ext === '.ndjson' || ext === '.jsonl') {
      exchanges.push(...parseNdjsonContent(content, relLabel, exchanges.length));
      continue;
    }

    if (ext === '.sh' || ext === '.curl' || ext === '.txt') {
      exchanges.push(...parseCurlContent(content, relLabel, exchanges.length));
      continue;
    }

    if (ext === '.json') {
      const parsed: unknown = JSON.parse(content);
      if (isHarDocument(parsed)) {
        exchanges.push(...parseHarContent(content, relLabel, exchanges.length));
      } else {
        exchanges.push(...parseNdjsonContent(content, relLabel, exchanges.length));
      }
      continue;
    }

    // Fallback: sniff content
    if (/^\s*curl\b/im.test(content)) {
      exchanges.push(...parseCurlContent(content, relLabel, exchanges.length));
    } else if (content.trimStart().startsWith('{') && content.includes('"entries"')) {
      exchanges.push(...parseHarContent(content, relLabel, exchanges.length));
    } else {
      exchanges.push(...parseNdjsonContent(content, relLabel, exchanges.length));
    }
  }

  if (bundleInputs.length > 0) {
    const bundleFiles = collectFiles(bundleInputs);
    for (const filePath of bundleFiles) {
      const ext = path.extname(filePath).toLowerCase();
      if (!BUNDLE_EXTENSIONS.has(ext)) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      sources.push(filePath);
      staticCandidates.push(...extractBundleEndpoints(content, path.basename(filePath)));
    }
  }

  return { exchanges, staticCandidates, rawFileBytes, sources };
}
