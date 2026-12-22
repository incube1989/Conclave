/**
 * ARCH-003.3 · safe JSON structure diagnostics (R3).
 *
 * The concrete `opencode run --format json` schema is UNKNOWN. To make the live
 * experience diagnosable WITHOUT ever storing model text, prompts, reasoning,
 * labels or secrets, this module records only the SHAPE of each JSON line:
 *
 *   - whether the line parsed as JSON;
 *   - the top-level kind (object/array/primitive);
 *   - the top-level field NAMES and value TYPES;
 *   - the event `type` token when it is a short, safe identifier;
 *   - nested field paths (names + types) up to a small depth.
 *
 * No string/number/boolean VALUES are stored — only their types. This is schema
 * evidence, not content. It is deliberately separate from the model-result
 * parser (see session-verify): format/envelope parsing must never be confused
 * with accepting a model answer.
 */
import { sha256Hex } from './journal.js';

/** JSON value type labels recorded by the shape reader. */
export type JsonValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'null'
  | 'object'
  | 'array'
  | 'undefined';

/** One recorded field: its name and value type (never its value). */
export interface JsonFieldShape {
  readonly name: string;
  readonly type: JsonValueType;
}

/** The sanitized shape of one JSON line. */
export interface JsonLineShape {
  readonly line: number;
  readonly parsed: boolean;
  readonly kind: JsonValueType | 'unparsed';
  /** Top-level `type` token when it is a short, safe identifier; else null. */
  readonly type_token: string | null;
  readonly fields: readonly JsonFieldShape[];
  /** Nested field paths as `name.name:type`, names and types only. */
  readonly nested: readonly string[];
}

/** Maximum nesting depth recorded (names/types only). */
const MAX_DEPTH = 3;
/** A `type` token must be short and identifier-like to be recorded. */
const SAFE_TOKEN_RE = /^[A-Za-z0-9._-]{1,64}$/;

function valueType(value: unknown): JsonValueType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'undefined':
      return 'undefined';
    default:
      return 'object';
  }
}

function safeTypeToken(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  return SAFE_TOKEN_RE.test(value) ? value : '<unrecognized>';
}

function collectNested(
  value: unknown,
  prefix: string,
  depth: number,
  acc: string[],
): void {
  if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNested(item, `${prefix}[]`, depth + 1, acc);
    }
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const type = valueType(child);
    acc.push(`${prefix}${key}:${type}`);
    if (type === 'object') {
      collectNested(child, `${prefix}${key}.`, depth + 1, acc);
    }
  }
}

function describeParsed(line: number, value: unknown): JsonLineShape {
  const kind = valueType(value);
  if (kind !== 'object' && kind !== 'array') {
    return { line, parsed: true, kind, type_token: null, fields: [], nested: [] };
  }
  if (kind === 'array') {
    const nested: string[] = [];
    collectNested(value, '', 0, nested);
    return {
      line,
      parsed: true,
      kind,
      type_token: null,
      fields: [{ name: '<array>', type: 'array' }],
      nested: nested.slice(0, 64),
    };
  }
  const obj = value as Record<string, unknown>;
  const fields: JsonFieldShape[] = Object.entries(obj).map(([name, v]) => ({
    name,
    type: valueType(v),
  }));
  const nested: string[] = [];
  collectNested(obj, '', 0, nested);
  return {
    line,
    parsed: true,
    kind: 'object',
    type_token: safeTypeToken(obj['type']),
    fields,
    nested: nested.slice(0, 64),
  };
}

/** Describe the sanitized shape of every JSON-ish line of a stdout stream. */
export function describeJsonLines(stdout: string): JsonLineShape[] {
  const out: JsonLineShape[] = [];
  let index = 0;
  for (const raw of stdout.split(/\r?\n/)) {
    index += 1;
    const line = raw.trim();
    if (line === '' || (line[0] !== '{' && line[0] !== '[')) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      out.push({ line: index, parsed: false, kind: 'unparsed', type_token: null, fields: [], nested: [] });
      continue;
    }
    out.push(describeParsed(index, parsed));
  }
  return out;
}

/** Aggregate shape diagnostics per client stage (all sanitized). */
export interface JsonShapeReport {
  readonly note: string;
  readonly stages: Readonly<Record<string, readonly JsonLineShape[]>>;
}

/** Build a shape report for the named stages, and a stable hash of it. */
export function buildShapeReport(
  stages: Readonly<Record<string, string>>,
): { readonly report: JsonShapeReport; readonly sha256: string } {
  const shaped: Record<string, readonly JsonLineShape[]> = {};
  for (const [name, stdout] of Object.entries(stages)) {
    shaped[name] = describeJsonLines(stdout);
  }
  const report: JsonShapeReport = {
    note: 'schema-only: field names and value types; no values, text, prompts or secrets',
    stages: shaped,
  };
  return { report, sha256: sha256Hex(JSON.stringify(report)) };
}
