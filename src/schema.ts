import type { ObjectPropertySchema, StringFormat, TypeNode } from './types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const URI_RE = /^https?:\/\/[^\s/$.?#].\S*$/i;

function detectStringFormat(value: string): StringFormat | undefined {
  if (UUID_RE.test(value)) return 'uuid';
  if (ISO_DATETIME_RE.test(value)) return 'date-time';
  if (ISO_DATE_RE.test(value)) return 'date';
  if (EMAIL_RE.test(value)) return 'email';
  if (URI_RE.test(value)) return 'uri';
  return undefined;
}

/**
 * Infers a `TypeNode` from a single runtime JSON value.
 */
export function inferTypeNode(value: unknown): TypeNode {
  if (value === null || value === undefined) {
    return { kind: 'null' };
  }
  if (typeof value === 'boolean') {
    return { kind: 'boolean' };
  }
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= 1_500_000_000_000 && value <= 2_500_000_000_000) {
        return { kind: 'integer', format: 'unix-ms' };
      }
      if (value >= 1_500_000_000 && value <= 2_500_000_000) {
        return { kind: 'integer', format: 'unix-s' };
      }
      return { kind: 'integer' };
    }
    return { kind: 'number' };
  }
  if (typeof value === 'string') {
    const format = detectStringFormat(value);
    if (format) return { kind: 'string', format };
    return { kind: 'string' };
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return { kind: 'array', items: { kind: 'unknown' } };
    }
    let itemNode = inferTypeNode(value[0]);
    for (let i = 1; i < value.length; i++) {
      itemNode = mergeTypeNodes(itemNode, inferTypeNode(value[i]));
    }
    return { kind: 'array', items: itemNode };
  }
  if (typeof value === 'object') {
    const properties: Record<string, ObjectPropertySchema> = {};
    for (const [key, propVal] of Object.entries(value as Record<string, unknown>)) {
      if (propVal === undefined) continue;
      if (propVal === null) {
        properties[key] = { schema: { kind: 'null' }, required: true, nullable: true };
      } else {
        properties[key] = {
          schema: inferTypeNode(propVal),
          required: true,
          nullable: false,
        };
      }
    }
    return { kind: 'object', properties };
  }
  return { kind: 'unknown' };
}

function isSamePrimitive(a: TypeNode, b: TypeNode): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'string' && b.kind === 'string') {
    return a.format === b.format;
  }
  if (a.kind === 'integer' && b.kind === 'integer') {
    return a.format === b.format;
  }
  return a.kind !== 'array' && a.kind !== 'object' && a.kind !== 'union';
}

function flattenUnion(node: TypeNode): TypeNode[] {
  return node.kind === 'union' ? node.variants : [node];
}

/**
 * Unifies two `TypeNode` schemas across multiple observed API samples.
 */
export function mergeTypeNodes(a: TypeNode, b: TypeNode): TypeNode {
  if (a.kind === 'unknown') return b;
  if (b.kind === 'unknown') return a;

  if (a.kind === 'null' && b.kind === 'null') return { kind: 'null' };

  if (isSamePrimitive(a, b)) return a;

  if (
    (a.kind === 'integer' && b.kind === 'number') ||
    (a.kind === 'number' && b.kind === 'integer')
  ) {
    return { kind: 'number' };
  }

  if (a.kind === 'integer' && b.kind === 'integer') {
    return a.format === b.format ? a : { kind: 'integer' };
  }

  if (a.kind === 'string' && b.kind === 'string') {
    const enumSet = new Set<string>([...(a.enumValues ?? []), ...(b.enumValues ?? [])]);
    const merged: TypeNode = {
      kind: 'string',
      ...(a.format && a.format === b.format ? { format: a.format } : {}),
      ...(enumSet.size >= 2 && enumSet.size <= 8 ? { enumValues: [...enumSet].sort() } : {}),
    };
    return merged;
  }

  if (a.kind === 'array' && b.kind === 'array') {
    return {
      kind: 'array',
      items: mergeTypeNodes(a.items, b.items),
    };
  }

  if (a.kind === 'object' && b.kind === 'object') {
    const allKeys = new Set([
      ...Object.keys(a.properties),
      ...Object.keys(b.properties),
    ]);
    const properties: Record<string, ObjectPropertySchema> = {};

    for (const key of allKeys) {
      const propA = a.properties[key];
      const propB = b.properties[key];

      if (propA && propB) {
        let mergedSchema: TypeNode;
        let nullable = propA.nullable || propB.nullable;
        if (propA.schema.kind === 'null' && propB.schema.kind !== 'null') {
          mergedSchema = propB.schema;
          nullable = true;
        } else if (propB.schema.kind === 'null' && propA.schema.kind !== 'null') {
          mergedSchema = propA.schema;
          nullable = true;
        } else {
          mergedSchema = mergeTypeNodes(propA.schema, propB.schema);
        }
        properties[key] = {
          schema: mergedSchema,
          required: propA.required && propB.required,
          nullable,
        };
      } else {
        const present = propA ?? propB!;
        properties[key] = {
          schema: present.schema,
          required: false,
          nullable: present.nullable,
        };
      }
    }

    return { kind: 'object', properties };
  }

  // Fallback union flattening and pairwise deduplication
  const rawVariants = [...flattenUnion(a), ...flattenUnion(b)].filter(
    (v) => v.kind !== 'unknown'
  );
  const mergedVariants: TypeNode[] = [];
  for (const variant of rawVariants) {
    const existingIdx = mergedVariants.findIndex(
      (existing) =>
        existing.kind === variant.kind &&
        (existing.kind !== 'union')
    );
    if (existingIdx >= 0 && mergedVariants[existingIdx]!.kind !== 'null') {
      mergedVariants[existingIdx] = mergeTypeNodes(mergedVariants[existingIdx]!, variant);
    } else if (!mergedVariants.some((e) => isSamePrimitive(e, variant))) {
      mergedVariants.push(variant);
    }
  }

  if (mergedVariants.length === 0) return { kind: 'unknown' };
  if (mergedVariants.length === 1) return mergedVariants[0]!;
  return { kind: 'union', variants: mergedVariants };
}

/**
 * Enhances string nodes inside an inferred `TypeNode` with enum annotations when
 * multiple samples yield a small finite vocabulary of short strings.
 */
export function annotateStringEnums(
  samples: unknown[],
  rootSchema: TypeNode
): TypeNode {
  if (samples.length < 3) return rootSchema;

  const valueSets = new Map<string, Set<string>>();

  const collect = (val: unknown, path: string): void => {
    if (typeof val === 'string') {
      if (val.length > 0 && val.length <= 40 && !detectStringFormat(val)) {
        const set = valueSets.get(path) ?? new Set<string>();
        set.add(val);
        valueSets.set(path, set);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) collect(item, `${path}[]`);
      return;
    }
    if (val && typeof val === 'object') {
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        collect(v, `${path}.${k}`);
      }
    }
  };

  for (const sample of samples) collect(sample, '$');

  const apply = (node: TypeNode, path: string): TypeNode => {
    if (node.kind === 'string' && !node.format) {
      const set = valueSets.get(path);
      if (set && set.size >= 2 && set.size <= 6) {
        const totalSamplesForField = samples.length;
        if (set.size < totalSamplesForField || totalSamplesForField >= 3) {
          return { ...node, enumValues: [...set].sort() };
        }
      }
      return node;
    }
    if (node.kind === 'array') {
      return { ...node, items: apply(node.items, `${path}[]`) };
    }
    if (node.kind === 'object') {
      const nextProps: Record<string, ObjectPropertySchema> = {};
      for (const [k, prop] of Object.entries(node.properties)) {
        nextProps[k] = {
          ...prop,
          schema: apply(prop.schema, `${path}.${k}`),
        };
      }
      return { kind: 'object', properties: nextProps };
    }
    return node;
  };

  return apply(rootSchema, '$');
}

/**
 * Converts a `TypeNode` to an OpenAPI 3.1 / JSON Schema Draft 2020-12 object.
 */
export function typeNodeToJsonSchema(
  node: TypeNode,
  nullable = false
): Record<string, unknown> {
  const wrapNullable = (base: Record<string, unknown>): Record<string, unknown> => {
    if (!nullable) return base;
    if (typeof base.type === 'string') {
      return { ...base, type: [base.type, 'null'] };
    }
    if (Array.isArray(base.anyOf)) {
      return { anyOf: [...base.anyOf, { type: 'null' }] };
    }
    return { anyOf: [base, { type: 'null' }] };
  };

  switch (node.kind) {
    case 'null':
      return { type: 'null' };
    case 'boolean':
      return wrapNullable({ type: 'boolean' });
    case 'integer':
      return wrapNullable({
        type: 'integer',
        ...(node.format === 'unix-ms' || node.format === 'unix-s' ? { format: 'int64' } : {}),
      });
    case 'number':
      return wrapNullable({ type: 'number' });
    case 'string': {
      const schema: Record<string, unknown> = { type: 'string' };
      if (node.format) schema.format = node.format;
      if (node.enumValues && node.enumValues.length > 0) {
        schema.enum = node.enumValues;
      }
      return wrapNullable(schema);
    }
    case 'array':
      return wrapNullable({
        type: 'array',
        items: typeNodeToJsonSchema(node.items),
      });
    case 'object': {
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, prop] of Object.entries(node.properties)) {
        properties[key] = typeNodeToJsonSchema(prop.schema, prop.nullable);
        if (prop.required) required.push(key);
      }
      const out: Record<string, unknown> = {
        type: 'object',
        properties,
      };
      if (required.length > 0) out.required = required.sort();
      return wrapNullable(out);
    }
    case 'union':
      return {
        anyOf: node.variants.map((v) => typeNodeToJsonSchema(v)),
      };
    case 'unknown':
    default:
      return {};
  }
}

function formatPropertyKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

/**
 * Renders a `TypeNode` as an idiomatic TypeScript type expression.
 */
export function typeNodeToTs(node: TypeNode, indentLevel = 0): string {
  const indent = '  '.repeat(indentLevel);
  const innerIndent = '  '.repeat(indentLevel + 1);

  switch (node.kind) {
    case 'null':
      return 'null';
    case 'boolean':
      return 'boolean';
    case 'integer':
    case 'number':
      return 'number';
    case 'string':
      if (node.enumValues && node.enumValues.length > 0) {
        return node.enumValues.map((v) => JSON.stringify(v)).join(' | ');
      }
      return 'string';
    case 'array': {
      const itemTs = typeNodeToTs(node.items, indentLevel);
      if (itemTs.includes('|') || itemTs.includes('\n')) {
        return `Array<${itemTs}>`;
      }
      return `${itemTs}[]`;
    }
    case 'object': {
      const entries = Object.entries(node.properties);
      if (entries.length === 0) return 'Record<string, unknown>';
      const lines = entries.map(([key, prop]) => {
        const opt = prop.required ? '' : '?';
        const valTs = typeNodeToTs(prop.schema, indentLevel + 1);
        const nullSuffix = prop.nullable && valTs !== 'null' ? ' | null' : '';
        return `${innerIndent}${formatPropertyKey(key)}${opt}: ${valTs}${nullSuffix};`;
      });
      return `{\n${lines.join('\n')}\n${indent}}`;
    }
    case 'union':
      return node.variants.map((v) => typeNodeToTs(v, indentLevel)).join(' | ');
    case 'unknown':
    default:
      return 'unknown';
  }
}
