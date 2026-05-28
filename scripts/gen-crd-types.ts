#!/usr/bin/env npx tsx
// scripts/gen-crd-types.ts
//
// Generates TypeScript interfaces from CRD openAPIV3Schema definitions.
//
// Usage:
//   npx tsx scripts/gen-crd-types.ts [--out src/generated/crds/index.ts]
//
// The generated file is checked in and must stay in sync with the CRD YAML.
// Run this script whenever a CRD schema changes.
//
// CI guard (in .github/workflows/ci.yml):
//   npx tsx scripts/gen-crd-types.ts && git diff --exit-code src/generated/crds/

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';

const REPO_ROOT = path.resolve(__dirname, '..');
// CRDs live in two charts after the 5→3 helm consolidation (commit 9f2204fd).
const CRD_DIRS = [
  path.join(REPO_ROOT, 'helm/distributed-core-operator/templates/crds'),
  path.join(REPO_ROOT, 'helm/platform-feature-crds/templates'),
];
const OUT_ARG = process.argv.indexOf('--out');
const OUT_PATH = OUT_ARG !== -1
  ? path.resolve(process.argv[OUT_ARG + 1]!)
  : path.join(REPO_ROOT, 'src/generated/crds/index.ts');

// ── JSON Schema → TypeScript type emission ────────────────────────────────────

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  enum?: unknown[];
  description?: string;
  additionalProperties?: JsonSchema | boolean;
  required?: string[];
  $ref?: string;
  'x-kubernetes-preserve-unknown-fields'?: boolean;
};

function emitType(schema: JsonSchema, indent: number): string {
  if (schema['x-kubernetes-preserve-unknown-fields']) return 'Record<string, unknown>';
  if (schema.$ref) return 'unknown';
  if (schema.enum) return schema.enum.map((v) => JSON.stringify(v)).join(' | ');

  switch (schema.type) {
    case 'string': return 'string';
    case 'integer':
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'array':
      return schema.items ? `Array<${emitType(schema.items, indent)}>` : 'unknown[]';
    case 'object':
      if (schema.additionalProperties) {
        if (typeof schema.additionalProperties === 'boolean') {
          return 'Record<string, unknown>';
        }
        return `Record<string, ${emitType(schema.additionalProperties, indent)}>`;
      }
      if (!schema.properties) return 'Record<string, unknown>';
      return emitInterface(schema.properties, schema.required ?? [], indent);
    default:
      return 'unknown';
  }
}

function emitInterface(props: Record<string, JsonSchema>, required: string[], indent: number): string {
  const pad = ' '.repeat(indent);
  const inner = Object.entries(props)
    .map(([k, v]) => {
      const opt = required.includes(k) ? '' : '?';
      const doc = v.description ? `${pad}  /** ${v.description.replace(/\n\s*/g, ' ').trim()} */\n` : '';
      return `${doc}${pad}  ${/\W/.test(k) ? JSON.stringify(k) : k}${opt}: ${emitType(v, indent + 2)};`;
    })
    .join('\n');
  return `{\n${inner}\n${pad}}`;
}

// ── CRD parsing ───────────────────────────────────────────────────────────────

interface CrdFile {
  metadata: { name: string };
  spec: {
    group: string;
    names: { kind: string };
    versions: Array<{
      name: string;
      schema?: { openAPIV3Schema?: JsonSchema };
    }>;
  };
}

function loadCrds(): CrdFile[] {
  return CRD_DIRS.flatMap((dir) =>
    fs.readdirSync(dir)
      .filter((f) => f.endsWith('.yaml') && !f.startsWith('_') && !f.includes('hook'))
      .flatMap((f) => {
        const raw = fs.readFileSync(path.join(dir, f), 'utf8');
        // CRD bodies are wrapped in `{{- if .Values.crds.* }} ... {{- end }}`.
        // Strip any line whose trimmed start is `{{` so the remainder parses as YAML.
        const stripped = raw.split('\n').filter((l) => !l.trim().startsWith('{{')).join('\n');
        try {
          return [yaml.load(stripped) as CrdFile];
        } catch {
          return [];
        }
      }),
  )
    .filter((d) => d?.spec?.names?.kind != null)
    .sort((a, b) => a.spec.names.kind.localeCompare(b.spec.names.kind));
}

// ── Code generation ───────────────────────────────────────────────────────────

function generate(): string {
  const crds = loadCrds();
  const lines: string[] = [
    `// src/generated/crds/index.ts`,
    `// AUTO-GENERATED — do not edit by hand.`,
    `// Regenerate with: npx tsx scripts/gen-crd-types.ts`,
    `// Source of truth: helm/distributed-core-operator/templates/crds/ + helm/platform-feature-crds/templates/`,
    ``,
    `// Shared metadata fields for all CRs.`,
    `export interface CrObjectMeta {`,
    `  name: string;`,
    `  namespace?: string;`,
    `  uid?: string;`,
    `  resourceVersion?: string;`,
    `  generation?: number;`,
    `  labels?: Record<string, string>;`,
    `  annotations?: Record<string, string>;`,
    `  finalizers?: string[];`,
    `  deletionTimestamp?: string | null;`,
    `  ownerReferences?: Array<{`,
    `    apiVersion: string;`,
    `    kind: string;`,
    `    name: string;`,
    `    uid: string;`,
    `    controller?: boolean;`,
    `    blockOwnerDeletion?: boolean;`,
    `  }>;`,
    `}`,
    ``,
  ];

  for (const crd of crds) {
    const version = crd.spec.versions[0];
    if (!version) continue;
    const schema = version.schema?.openAPIV3Schema;
    if (!schema?.properties) continue;

    const kind = crd.spec.names.kind;
    const apiVersion = `${crd.spec.group}/${version.name}`;
    const specSchema = schema.properties['spec'];
    const statusSchema = schema.properties['status'];

    if (specSchema) {
      const specType = emitType(specSchema, 0);
      lines.push(`/** spec for ${kind} CR (${apiVersion}). */`);
      lines.push(specType.startsWith('{')
        ? `export interface ${kind}Spec ${specType}`
        : `export type ${kind}Spec = ${specType};`);
      lines.push('');
    }

    if (statusSchema) {
      const statusType = emitType(statusSchema, 0);
      lines.push(`/** status subresource for ${kind} CR. */`);
      lines.push(statusType.startsWith('{')
        ? `export interface ${kind}Status ${statusType}`
        : `export type ${kind}Status = ${statusType};`);
      lines.push('');
    }

    lines.push(`/** Full ${kind} CustomResource. */`);
    lines.push(`export interface ${kind}Cr {`);
    lines.push(`  apiVersion: '${apiVersion}';`);
    lines.push(`  kind: '${kind}';`);
    lines.push(`  metadata: CrObjectMeta;`);
    if (specSchema) lines.push(`  spec: ${kind}Spec;`);
    if (statusSchema) lines.push(`  status?: ${kind}Status;`);
    lines.push(`}`);
    lines.push('');
  }

  return lines.join('\n');
}

// ── Entry point ───────────────────────────────────────────────────────────────

const output = generate();
fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, output, 'utf8');
console.log(`Generated ${OUT_PATH} (${crdsCount()} CRDs)`);

function crdsCount(): number {
  return loadCrds().length;
}
