#!/usr/bin/env node
import path from 'node:path';
import { runDemo } from './demo.js';
import { diffApis, loadModelForDiff } from './diff.js';
import { buildApiModelFromPaths, writeGeneratedArtifacts } from './forge.js';
import {
  formatApiReport,
  formatDiffReport,
  formatVerifyReport,
} from './reporters/formatters.js';
import type { OutputFormat } from './types.js';
import { verifyGeneratedDir } from './verifier.js';

const USAGE = `harforge v0.1.0 — Zero-LLM API reverse-engineering compiler

Usage:
  harforge forge <input...> [--out <dir>] [--name <ClientName>] [--base-url <url>] [--bundle <path...>] [--include-html] [--verify] [--format text|json|markdown|html]
  harforge inspect <input...> [--bundle <path...>] [--include-html] [--format text|json|markdown|html]
  harforge verify <generated-dir> [--format text|json|markdown]
  harforge diff <base> <head> [--fail-on-breaking] [--format text|json|markdown]
  harforge demo [--out <dir>]

Options:
  --out <dir>           Output directory for generated SDK, OpenAPI 3.1, SKILL.md, and replay suite (default: ./harforge-sdk)
  --name <name>         Override generated TypeScript client class name (e.g., StripeClient)
  --base-url <url>      Override primary server base URL
  --bundle <path>       JS/TS source file or bundle directory to cross-reference static fetch/axios routes (repeatable)
  --include-html        Keep text/html responses instead of dropping document navigations
  --verify              Run offline loopback replay verification immediately after forging
  --fail-on-breaking    Exit 1 if breaking API drift is detected in diff
  --format <fmt>        Output format: text | json | markdown | html
  -h, --help            Show help
  -v, --version         Show version
`;

interface ParsedArgs {
  command: string;
  positionals: string[];
  outDir?: string;
  clientName?: string;
  baseUrl?: string;
  bundles: string[];
  includeHtml: boolean;
  verify: boolean;
  failOnBreaking: boolean;
  format: OutputFormat;
  help: boolean;
  version: boolean;
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const bundles: string[] = [];
  let outDir: string | undefined;
  let clientName: string | undefined;
  let baseUrl: string | undefined;
  let includeHtml = false;
  let verify = false;
  let failOnBreaking = false;
  let format: OutputFormat = 'text';
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '-v' || arg === '--version') version = true;
    else if (arg === '--include-html') includeHtml = true;
    else if (arg === '--verify') verify = true;
    else if (arg === '--fail-on-breaking') failOnBreaking = true;
    else if (arg === '--out' && i + 1 < argv.length) outDir = argv[++i];
    else if (arg === '--name' && i + 1 < argv.length) clientName = argv[++i];
    else if (arg === '--base-url' && i + 1 < argv.length) baseUrl = argv[++i];
    else if (arg === '--bundle' && i + 1 < argv.length) bundles.push(argv[++i]!);
    else if (arg === '--format' && i + 1 < argv.length) {
      const fmt = argv[++i] as OutputFormat;
      if (['text', 'json', 'markdown', 'html'].includes(fmt)) {
        format = fmt;
      } else {
        throw new Error(`Unsupported --format value: ${fmt}`);
      }
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  const command = positionals[0] || '';
  return {
    command,
    positionals: positionals.slice(1),
    bundles,
    includeHtml,
    verify,
    failOnBreaking,
    format,
    help,
    version,
    ...(outDir ? { outDir } : {}),
    ...(clientName ? { clientName } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

async function main(): Promise<void> {
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }

  if (parsed.version) {
    console.log('0.1.0');
    return;
  }

  if (parsed.help || !parsed.command) {
    console.log(USAGE.trim());
    return;
  }

  if (parsed.command === 'demo') {
    const res = await runDemo(parsed.outDir ? { outDir: parsed.outDir, cleanup: false } : {});
    console.log(res.summaryText);
    if (!res.passed) process.exitCode = 1;
    return;
  }

  if (parsed.command === 'inspect') {
    if (parsed.positionals.length === 0) {
      console.error('inspect requires at least one input path');
      process.exitCode = 2;
      return;
    }
    const model = buildApiModelFromPaths({
      inputs: parsed.positionals,
      bundleInputs: parsed.bundles,
      includeHtml: parsed.includeHtml,
      ...(parsed.clientName ? { clientName: parsed.clientName } : {}),
      ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
    });
    console.log(formatApiReport(model, parsed.format));
    return;
  }

  if (parsed.command === 'forge') {
    if (parsed.positionals.length === 0) {
      console.error('forge requires at least one input path');
      process.exitCode = 2;
      return;
    }
    const model = buildApiModelFromPaths({
      inputs: parsed.positionals,
      bundleInputs: parsed.bundles,
      includeHtml: parsed.includeHtml,
      ...(parsed.clientName ? { clientName: parsed.clientName } : {}),
      ...(parsed.baseUrl ? { baseUrl: parsed.baseUrl } : {}),
    });
    const outDir = parsed.outDir || path.resolve(process.cwd(), 'harforge-sdk');
    const written = writeGeneratedArtifacts(model, outDir);
    const verifyReport = parsed.verify ? await verifyGeneratedDir(written.outDir) : undefined;
    console.log(formatApiReport(model, parsed.format, verifyReport));
    if (parsed.format === 'text') {
      console.log(`\nArtifacts written to: ${written.outDir}`);
    }
    if (verifyReport && !verifyReport.passed) {
      process.exitCode = 1;
    }
    return;
  }

  if (parsed.command === 'verify') {
    const targetDir = parsed.positionals[0];
    if (!targetDir) {
      console.error('verify requires a generated directory path');
      process.exitCode = 2;
      return;
    }
    const report = await verifyGeneratedDir(targetDir);
    console.log(formatVerifyReport(report, parsed.format));
    if (!report.passed) process.exitCode = 1;
    return;
  }

  if (parsed.command === 'diff') {
    const [basePath, headPath] = parsed.positionals;
    if (!basePath || !headPath) {
      console.error('diff requires <base> and <head> paths');
      process.exitCode = 2;
      return;
    }
    const baseModel = loadModelForDiff(basePath);
    const headModel = loadModelForDiff(headPath);
    const report = diffApis(baseModel, headModel, path.basename(basePath), path.basename(headPath));
    console.log(formatDiffReport(report, parsed.format));
    if (parsed.failOnBreaking && report.breakingCount > 0) {
      process.exitCode = 1;
    }
    return;
  }

  console.error(`Unknown command: ${parsed.command}\n\n${USAGE.trim()}`);
  process.exitCode = 2;
}

main().catch((err) => {
  console.error('harforge error:', err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
