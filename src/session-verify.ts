/**
 * ARCH-003.3 · session-resume verifier (diagnostics only).
 *
 * Verifies ONE resume run from independent evidence, never from free text:
 *
 *   1. the shared room: exactly one question Q (A -> B) and one linked answer R
 *      (B -> A, reply_to = Q.mid);
 *   2. label placement and NON-leakage: label2 rides in Q, label3 rides in R,
 *      the memory label (label1) must NOT appear in Q, R or A2's conclusion;
 *   3. STREAM IDENTITY (R1): the external OpenCode stream id of A2 must equal
 *      A1, and B's stream id must be INDEPENDENT (differ from A1). A missing or
 *      ambiguous id excludes PASS. The external OpenCode stream id is a
 *      different namespace from the MCP session_id and is never conflated;
 *   4. the independent journals of A and B: the live sequence
 *      A1.send(Q) -> B.inbox(Q) -> B.send(R) -> A2.inbox(R), with text hashes
 *      matching the room in both directions;
 *   5. A2's FINAL STRUCTURED RESULT — recognised ONLY by an explicit marker
 *      (`conclave_final:true`), so arbitrary JSON from reasoning or tool output
 *      is never mistaken for the answer;
 *   6. exactly ONE activation for (run_id, A, R.mid), bound to participant A;
 *   7. process exit codes and a persisted budget-exceeded flag.
 *
 * Anonymisation (R4): expectations hold only SHA-256 of external stream ids and
 * of MCP session ids — never the raw values. Raw ids and labels live only in
 * the stand's memory.
 *
 * Status is `PASS` only when every check holds, `FAIL` on any contradiction,
 * `INCONCLUSIVE` when evidence is missing or cannot be reliably extracted.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readDialogueEvents, type DialogueEvent } from './dialogue-verify.js';
import { EVENT_FILE, sha256Hex } from './journal.js';
import { listMessages, type RoomMessage } from './room.js';
import { listActivations, type ActivationRecord } from './signal.js';

/** A2's final structured result, reduced to ids, label hashes and a conclusion. */
export interface A2FinalResult {
  readonly questionMid: string;
  readonly answerMid: string;
  readonly label1Sha256: string;
  readonly label2Sha256: string;
  readonly label3Sha256: string;
  readonly conclusion: string;
}

/**
 * Classification of A2's stdout. `ok` carries the single CONFIRMED tagged
 * result; `error` is an explicit final error (MCP_UNAVAILABLE / TIMEOUT) and
 * excludes PASS; `ambiguous` is several distinct results; `unknown` is a tagged
 * result that appeared ONLY inside an unconfirmed tool/reasoning event;
 * `missing` is none.
 */
export type A2FinalClass =
  | { readonly kind: 'ok'; readonly result: A2FinalResult }
  | { readonly kind: 'error'; readonly markers: readonly string[] }
  | { readonly kind: 'ambiguous'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly reason: string }
  | { readonly kind: 'missing' };

/** The explicit marker a model answer must carry to be recognised (R3). */
export const FINAL_MARKER = 'conclave_final';

/** Fixed text substituted for a conclusion that carried a control label (R4.1). */
export const REDACTED_CONCLUSION = '[redacted: control label removed before storage]';

export interface ResumeExpectations {
  readonly runId: string;
  /** SHA-256 of A1's external OpenCode stream id (empty = missing). */
  readonly externalStreamIdA1Sha256: string;
  readonly externalStreamIdA2Sha256: string;
  readonly externalStreamIdBSha256: string;
  readonly bSessionIdSha256: string;
  readonly a2SessionIdSha256: string;
  readonly label1Sha256: string;
  readonly label2Sha256: string;
  readonly label3Sha256: string;
  /** ISO-8601 UTC marker: events/records older than it are outside the live run. */
  readonly since?: string;
  readonly a1ExitCode?: number | null;
  readonly bExitCode?: number | null;
  readonly a2ExitCode?: number | null;
  readonly a2FinalResult?: A2FinalClass | null;
  readonly activationCount?: number;
  /** True when the live run exceeded its time budget (cannot be reverted). */
  readonly budgetExceeded?: boolean;
  readonly questionMid?: string;
  readonly answerMid?: string;
  /**
   * Set by the stand when the persisted conclusion carried a control label and
   * was REDACTED before storage (R4.1). The raw label is never written.
   */
  readonly a2ConclusionLabelLeak?: boolean;
  /**
   * Set by the stand when a control-label invariant was broken before a launch
   * (a leaked memory label, or a missing required label) — R4.2/R6.2. The value
   * is a SANITIZED description that never contains the raw label. An established
   * violation is FAIL and can never be reverted to PASS.
   */
  readonly labelViolation?: string;
  /**
   * Set by the stand when a leaked label could NOT be fully scrubbed from the
   * synthetic room (cleanup incomplete) — R4.3. A failed cleanup is never
   * reported as success.
   */
  readonly roomLabelResidual?: boolean;
  /**
   * Set by the stand when the scenario did not run to completion (unknown
   * stream id, no signal, budget). Such a run is INCONCLUSIVE, never PASS.
   */
  readonly aborted?: string;
}

export interface ResumeEvidence {
  readonly roomDir: string;
  readonly journalA: string;
  readonly journalB: string;
  readonly activationDir: string;
  readonly expectations: ResumeExpectations;
}

export type ResumeStatus = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

export interface ResumeObserved {
  readonly run_id: string | null;
  readonly message_count: number;
  readonly question_mid: string | null;
  readonly answer_mid: string | null;
  readonly reply_to: string | null;
  readonly question_session_sha256: string | null;
  readonly answer_session_sha256: string | null;
  readonly a2_session_sha256: string | null;
  readonly a1_stream_id_sha256: string | null;
  readonly a2_stream_id_sha256: string | null;
  readonly b_stream_id_sha256: string | null;
  readonly stream_a1_equals_a2: boolean;
  readonly stream_b_independent: boolean;
  readonly question_ts: string | null;
  readonly answer_ts: string | null;
  readonly a_send_ts: string | null;
  readonly b_inbox_ts: string | null;
  readonly b_send_ts: string | null;
  readonly a_inbox_ts: string | null;
  readonly activation_count: number;
  readonly a2_final_kind: string;
  readonly a1_exit_code: number | null;
  readonly b_exit_code: number | null;
  readonly a2_exit_code: number | null;
}

export interface ResumeVerifyResult {
  readonly status: ResumeStatus;
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly inconclusive: readonly string[];
  readonly observed: ResumeObserved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalExitCode(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  return undefined;
}

const ERROR_MARKER_RE = /\b(MCP_UNAVAILABLE|TIMEOUT)\b/;

function parseTaggedResult(obj: Record<string, unknown>): A2FinalResult | null {
  if (obj[FINAL_MARKER] !== true) {
    return null;
  }
  const questionMid = obj['question_mid'];
  const answerMid = obj['answer_mid'];
  const label1 = obj['label1'];
  const label2 = obj['label2'];
  const label3 = obj['label3'];
  if (
    typeof questionMid === 'string' &&
    typeof answerMid === 'string' &&
    typeof label1 === 'string' &&
    typeof label2 === 'string' &&
    typeof label3 === 'string'
  ) {
    return {
      questionMid,
      answerMid,
      label1Sha256: sha256Hex(label1),
      label2Sha256: sha256Hex(label2),
      label3Sha256: sha256Hex(label3),
      conclusion: typeof obj['conclusion'] === 'string' ? obj['conclusion'] : '',
    };
  }
  return null;
}

/**
 * R3.2 · POSITIVE identification of the final-answer source.
 *
 * A tagged result is accepted ONLY from an explicitly allowed form:
 *   1. the top-level object is itself tagged (`conclave_final:true` + fields) —
 *      the format-independent CONTRACT form;
 *   2. the whole line is a JSON string that parses to such a tagged object;
 *   3. an envelope whose `type` is in the POSITIVE allow-list below carries the
 *      tagged result as a JSON string inside a text-like field.
 *
 * `ANSWER_ENVELOPE_TYPES` holds the CONFIRMED final-answer envelope types:
 *   - `message` — the SYNTHETIC test-stub envelope (top-level text field);
 *   - `text`    — the REAL OpenCode `--format json` assistant-text event, whose
 *                 assistant text sits in `part.text` (observed in ARCH-003.3 S4).
 * Every other envelope type (`tool_use`, `reasoning`, `step_start`, `step_finish`,
 * …) is NOT a source; a tagged result buried there yields INCONCLUSIVE.
 *
 * An explicit non-assistant role (`tool`/`system`/`user`) is NEVER the
 * assistant's final answer, whatever the envelope type.
 */
const ANSWER_ENVELOPE_TYPES: ReadonlySet<string> = new Set(['message', 'text']);
/** Envelope roles that are never the assistant's final answer (R3.2). */
const NON_ASSISTANT_ROLES: ReadonlySet<string> = new Set(['tool', 'system', 'user']);
/** Text-like fields that may carry a JSON-encoded tagged result (R3.1). */
const TEXT_FIELD_KEYS = ['text', 'output', 'content', 'result', 'message', 'data'] as const;

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Bounded recursive search for a tagged result anywhere in a value. */
function containsTagged(value: unknown, depth = 0): boolean {
  if (depth > 5) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsTagged(item, depth + 1));
  }
  if (typeof value === 'object' && value !== null) {
    const obj = value as Record<string, unknown>;
    if (parseTaggedResult(obj) !== null) {
      return true;
    }
    return Object.values(obj).some((child) => containsTagged(child, depth + 1));
  }
  if (typeof value === 'string') {
    const inner = tryParseJson(value);
    return inner !== null && containsTagged(inner, depth + 1);
  }
  return false;
}

interface LineCandidates {
  readonly candidates: readonly A2FinalResult[];
  /** A tagged result was present but only where it cannot be confirmed. */
  readonly unconfirmed: boolean;
}

/**
 * Extract final-answer candidates from ONE parsed line using a POSITIVE
 * allow-list (R3.2/R3.3): the SOURCE is classified BEFORE the CONTENT. A bare
 * JSON string line is unwrapped and re-classified by the SAME rules, so strings
 * and objects are treated identically. Only two confirmed sources exist:
 *   1. the direct contract form — the object itself is tagged AND carries no
 *      conflicting source marker (`type`/non-assistant `role`); or
 *   2. an ALLOWED envelope — `type` is in the positive list and `role` is not a
 *      non-assistant role — carrying a tagged JSON string in a text-like field.
 * Any present `type` that is not in the list, and any non-assistant `role`,
 * excludes a confirmed answer REGARDLESS of where the tagged fields are placed.
 */
function extractLineCandidates(parsed: unknown, depth = 0): LineCandidates {
  // A bare JSON string line: unwrap once and apply the SAME rules (unified).
  if (typeof parsed === 'string') {
    if (depth > 0) {
      return { candidates: [], unconfirmed: false };
    }
    const inner = tryParseJson(parsed);
    if (inner === null) {
      return { candidates: [], unconfirmed: false };
    }
    return extractLineCandidates(inner, depth + 1);
  }
  if (!isRecord(parsed)) {
    return { candidates: [], unconfirmed: false };
  }
  // An explicit non-assistant role is never the assistant's final answer (R3.2).
  const role = parsed['role'];
  if (typeof role === 'string' && NON_ASSISTANT_ROLES.has(role.toLowerCase())) {
    return { candidates: [], unconfirmed: containsTagged(parsed) };
  }
  // R3.3: if a `type` marker is present it MUST be an ALLOWED envelope, checked
  // BEFORE the result is parsed. An unknown or explicitly-invalid source excludes
  // a confirmed answer whatever the placement of the tagged fields.
  if (Object.prototype.hasOwnProperty.call(parsed, 'type')) {
    const type = parsed['type'];
    if (typeof type !== 'string' || !ANSWER_ENVELOPE_TYPES.has(type.toLowerCase())) {
      return { candidates: [], unconfirmed: containsTagged(parsed) };
    }
    // Allowed envelope: the tagged result must sit in a text-like carrier —
    // either a top-level text field (synthetic `message`) or `part.text`
    // (real OpenCode `text` event). `part.state.output` (tool output) is never a
    // carrier because `tool_use` is not an allowed envelope type.
    const carriers: string[] = [];
    for (const key of TEXT_FIELD_KEYS) {
      const value = parsed[key];
      if (typeof value === 'string') {
        carriers.push(value);
      }
    }
    const part = parsed['part'];
    if (isRecord(part) && typeof part['text'] === 'string') {
      carriers.push(part['text']);
    }
    const candidates: A2FinalResult[] = [];
    for (const carrier of carriers) {
      const inner = tryParseJson(carrier);
      if (isRecord(inner)) {
        const tagged = parseTaggedResult(inner);
        if (tagged !== null) {
          candidates.push(tagged);
        }
      }
    }
    return candidates.length > 0
      ? { candidates, unconfirmed: false }
      : { candidates: [], unconfirmed: containsTagged(parsed) };
  }
  // No conflicting source marker: accept ONLY the direct contract form (R3.3).
  const direct = parseTaggedResult(parsed);
  if (direct !== null) {
    return { candidates: [direct], unconfirmed: false };
  }
  return { candidates: [], unconfirmed: containsTagged(parsed) };
}

/**
 * Classify A2's stdout:
 * - an explicit error marker (MCP_UNAVAILABLE/TIMEOUT) anywhere => `error`
 *   (this excludes PASS even if a tagged result is also present);
 * - exactly one distinct CONFIRMED tagged result => `ok`;
 * - several distinct confirmed results => `ambiguous`;
 * - a tagged result only inside an UNCONFIRMED source (a tool/reasoning event,
 *   an unknown envelope type, or a non-assistant role) => `unknown`;
 * - none => `missing`.
 * The marker alone is never trusted: the result must appear in a CONFIRMED form
 * (R3.2 positive allow-list).
 */
export function classifyA2Result(stdout: string): A2FinalClass {
  const results: A2FinalResult[] = [];
  const seen = new Set<string>();
  const markers = new Set<string>();
  let unconfirmed = false;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') {
      continue;
    }
    const marker = line.match(ERROR_MARKER_RE);
    if (marker !== null) {
      markers.add(marker[1] as string);
      continue;
    }
    if (line[0] !== '{' && line[0] !== '[' && line[0] !== '"') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const extracted = extractLineCandidates(parsed);
    unconfirmed = unconfirmed || extracted.unconfirmed;
    for (const result of extracted.candidates) {
      const key = JSON.stringify(result);
      if (!seen.has(key)) {
        seen.add(key);
        results.push(result);
      }
    }
  }
  if (markers.size > 0) {
    return { kind: 'error', markers: [...markers] };
  }
  if (results.length === 1) {
    return { kind: 'ok', result: results[0] as A2FinalResult };
  }
  if (results.length > 1) {
    return { kind: 'ambiguous', reason: 'multiple distinct structured results' };
  }
  if (unconfirmed) {
    return {
      kind: 'unknown',
      reason: 'a tagged result appeared only under a source that is not a confirmed final-answer event',
    };
  }
  return { kind: 'missing' };
}

/** Extract A2's tagged final result, or null when not reliably extractable. */
export function parseA2FinalResult(stdout: string): A2FinalResult | null {
  const classified = classifyA2Result(stdout);
  return classified.kind === 'ok' ? classified.result : null;
}

/** Keys under which a machine-readable external stream id may appear. */
const STREAM_ID_KEYS = ['session_id', 'sessionID', 'stream_id', 'streamID', 'session'] as const;

export interface StreamIdExtraction {
  readonly id: string | null;
  /** True when more than one distinct id was seen (cannot address confidently). */
  readonly ambiguous: boolean;
}

/**
 * Extract the machine-readable external stream id from a CLI's JSON output.
 *
 * This parses the CLI ENVELOPE (format level), deliberately separate from the
 * model-result parser above. ASSUMPTION (recorded in the report): the concrete
 * `opencode run --format json` schema is unverified. This tolerant reader
 * accepts a string under any of
 * `session_id`/`sessionID`/`stream_id`/`streamID`/`session` on a JSON line and
 * refuses to guess when several distinct ids are present.
 */
export function extractStreamId(stdout: string): StreamIdExtraction {
  const ids = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line[0] !== '{') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    for (const key of STREAM_ID_KEYS) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim() !== '') {
        ids.add(value);
      }
    }
  }
  const list = [...ids];
  if (list.length === 0) {
    return { id: null, ambiguous: false };
  }
  if (list.length > 1) {
    return { id: null, ambiguous: true };
  }
  return { id: list[0] as string, ambiguous: false };
}

/** A start event of one MCP server process (sanitized: ids and pids only). */
export interface McpStart {
  readonly ts: string;
  readonly profile: string;
  readonly session_id: string;
  readonly run_id: string;
  readonly pid: number | null;
  readonly ppid: number | null;
}

/** An end event of one MCP server process (sanitized: ids and pids only). */
export interface McpEnd {
  readonly ts: string;
  readonly profile: string;
  readonly session_id: string;
  readonly run_id: string;
  readonly pid: number | null;
  readonly ppid: number | null;
}

/** A paired MCP process lifecycle (start + optional end), identifiers hashed. */
export interface McpProcess {
  readonly session_id_sha256: string;
  readonly profile: string;
  readonly pid: number | null;
  readonly ppid: number | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly lifetime_ms: number | null;
  readonly end_observed: boolean;
}

function readMcpEvents(journalDir: string, eventName: 'start' | 'end'): McpStart[] {
  const file = path.join(journalDir, EVENT_FILE);
  if (!existsSync(file)) {
    return [];
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: McpStart[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed['event'] !== eventName) {
      continue;
    }
    const ts = parsed['ts'];
    const profile = parsed['profile'];
    const sessionId = parsed['session_id'];
    const runId = parsed['run_id'];
    if (
      typeof ts !== 'string' ||
      typeof profile !== 'string' ||
      typeof sessionId !== 'string' ||
      typeof runId !== 'string'
    ) {
      continue;
    }
    out.push({
      ts,
      profile,
      session_id: sessionId,
      run_id: runId,
      pid: typeof parsed['pid'] === 'number' ? parsed['pid'] : null,
      ppid: typeof parsed['ppid'] === 'number' ? parsed['ppid'] : null,
    });
  }
  return out;
}

/** Read the MCP `start` events from one journal (pid/ppid only, no argv). */
export function readMcpStarts(journalDir: string): McpStart[] {
  return readMcpEvents(journalDir, 'start');
}

/** Read the MCP `end` events from one journal (pid/ppid only, no argv). */
export function readMcpEnds(journalDir: string): McpEnd[] {
  return readMcpEvents(journalDir, 'end');
}

/** Pair start/end events by session id so start and end are told apart (R5). */
export function pairMcpProcesses(
  starts: readonly McpStart[],
  ends: readonly McpEnd[],
): McpProcess[] {
  const endBySession = new Map<string, McpEnd>();
  for (const end of ends) {
    endBySession.set(end.session_id, end);
  }
  return starts.map((start) => {
    const end = endBySession.get(start.session_id) ?? null;
    const startMs = Date.parse(start.ts);
    const endMs = end !== null ? Date.parse(end.ts) : NaN;
    const lifetime =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : null;
    return {
      session_id_sha256: sha256Hex(start.session_id),
      profile: start.profile,
      pid: start.pid,
      ppid: start.ppid,
      started_at: start.ts,
      ended_at: end !== null ? end.ts : null,
      lifetime_ms: lifetime,
      end_observed: end !== null,
    };
  });
}

function parseA2ResultEvidence(value: unknown): A2FinalResult | null {
  if (!isRecord(value)) {
    return null;
  }
  const conclusion = typeof value['conclusion'] === 'string' ? value['conclusion'] : '';
  // Raw-label shape (only meaningful when tagged); kept for the classifier path.
  const questionMid = value['question_mid'];
  const answerMid = value['answer_mid'];
  const label1 = value['label1'];
  const label2 = value['label2'];
  const label3 = value['label3'];
  if (
    typeof questionMid === 'string' &&
    typeof answerMid === 'string' &&
    typeof label1 === 'string' &&
    typeof label2 === 'string' &&
    typeof label3 === 'string'
  ) {
    return {
      questionMid,
      answerMid,
      label1Sha256: sha256Hex(label1),
      label2Sha256: sha256Hex(label2),
      label3Sha256: sha256Hex(label3),
      conclusion,
    };
  }
  // Hashed shape, as persisted in evidence.json (labels already reduced to SHA-256).
  const qMid = value['questionMid'];
  const aMid = value['answerMid'];
  const h1 = value['label1Sha256'];
  const h2 = value['label2Sha256'];
  const h3 = value['label3Sha256'];
  if (
    typeof qMid === 'string' &&
    typeof aMid === 'string' &&
    typeof h1 === 'string' &&
    typeof h2 === 'string' &&
    typeof h3 === 'string'
  ) {
    return {
      questionMid: qMid,
      answerMid: aMid,
      label1Sha256: h1,
      label2Sha256: h2,
      label3Sha256: h3,
      conclusion,
    };
  }
  return null;
}

function parseA2FinalClass(value: unknown): A2FinalClass | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const kind = value['kind'];
  if (kind === 'missing') {
    return { kind: 'missing' };
  }
  if (kind === 'ok') {
    const result = parseA2ResultEvidence(value['result']);
    return result === null ? undefined : { kind: 'ok', result };
  }
  if (kind === 'error') {
    const markers = value['markers'];
    if (!Array.isArray(markers) || !markers.every((m) => typeof m === 'string')) {
      return undefined;
    }
    return { kind: 'error', markers: markers as string[] };
  }
  if (kind === 'ambiguous') {
    const reason = value['reason'];
    if (typeof reason !== 'string') {
      return undefined;
    }
    return { kind: 'ambiguous', reason };
  }
  if (kind === 'unknown') {
    const reason = value['reason'];
    if (typeof reason !== 'string') {
      return undefined;
    }
    return { kind: 'unknown', reason };
  }
  return undefined;
}

/**
 * Validate an untrusted expectations object (e.g. parsed from a local JSON
 * file). Returns null when a required field is missing or mistyped.
 */
export function parseResumeExpectations(value: unknown): ResumeExpectations | null {
  if (!isRecord(value)) {
    return null;
  }
  const runId = value['runId'];
  const externalStreamIdA1Sha256 = value['externalStreamIdA1Sha256'];
  const externalStreamIdA2Sha256 = value['externalStreamIdA2Sha256'];
  const externalStreamIdBSha256 = value['externalStreamIdBSha256'];
  const bSessionIdSha256 = value['bSessionIdSha256'];
  const a2SessionIdSha256 = value['a2SessionIdSha256'];
  const label1Sha256 = value['label1Sha256'];
  const label2Sha256 = value['label2Sha256'];
  const label3Sha256 = value['label3Sha256'];
  if (
    typeof runId !== 'string' ||
    typeof externalStreamIdA1Sha256 !== 'string' ||
    typeof externalStreamIdA2Sha256 !== 'string' ||
    typeof externalStreamIdBSha256 !== 'string' ||
    typeof bSessionIdSha256 !== 'string' ||
    typeof a2SessionIdSha256 !== 'string' ||
    typeof label1Sha256 !== 'string' ||
    typeof label2Sha256 !== 'string' ||
    typeof label3Sha256 !== 'string'
  ) {
    return null;
  }
  const result: {
    runId: string;
    externalStreamIdA1Sha256: string;
    externalStreamIdA2Sha256: string;
    externalStreamIdBSha256: string;
    bSessionIdSha256: string;
    a2SessionIdSha256: string;
    label1Sha256: string;
    label2Sha256: string;
    label3Sha256: string;
    since?: string;
    a1ExitCode?: number | null;
    bExitCode?: number | null;
    a2ExitCode?: number | null;
    a2FinalResult?: A2FinalClass | null;
    activationCount?: number;
    budgetExceeded?: boolean;
    questionMid?: string;
    answerMid?: string;
    a2ConclusionLabelLeak?: boolean;
    labelViolation?: string;
    roomLabelResidual?: boolean;
    aborted?: string;
  } = {
    runId,
    externalStreamIdA1Sha256,
    externalStreamIdA2Sha256,
    externalStreamIdBSha256,
    bSessionIdSha256,
    a2SessionIdSha256,
    label1Sha256,
    label2Sha256,
    label3Sha256,
  };

  const since = optionalString(value['since']);
  if (since !== undefined) {
    result.since = since;
  }
  const a1ExitCode = optionalExitCode(value['a1ExitCode']);
  if (a1ExitCode !== undefined) {
    result.a1ExitCode = a1ExitCode;
  }
  const bExitCode = optionalExitCode(value['bExitCode']);
  if (bExitCode !== undefined) {
    result.bExitCode = bExitCode;
  }
  const a2ExitCode = optionalExitCode(value['a2ExitCode']);
  if (a2ExitCode !== undefined) {
    result.a2ExitCode = a2ExitCode;
  }
  if ('a2FinalResult' in value && value['a2FinalResult'] !== null) {
    const a2FinalResult = parseA2FinalClass(value['a2FinalResult']);
    if (a2FinalResult !== undefined) {
      result.a2FinalResult = a2FinalResult;
    }
  }
  if (typeof value['activationCount'] === 'number' && Number.isInteger(value['activationCount'])) {
    result.activationCount = value['activationCount'];
  }
  if (typeof value['budgetExceeded'] === 'boolean') {
    result.budgetExceeded = value['budgetExceeded'];
  }
  const questionMid = optionalString(value['questionMid']);
  if (questionMid !== undefined) {
    result.questionMid = questionMid;
  }
  const answerMid = optionalString(value['answerMid']);
  if (answerMid !== undefined) {
    result.answerMid = answerMid;
  }
  if (typeof value['a2ConclusionLabelLeak'] === 'boolean') {
    result.a2ConclusionLabelLeak = value['a2ConclusionLabelLeak'];
  }
  const labelViolation = optionalString(value['labelViolation']);
  if (labelViolation !== undefined) {
    result.labelViolation = labelViolation;
  }
  if (typeof value['roomLabelResidual'] === 'boolean') {
    result.roomLabelResidual = value['roomLabelResidual'];
  }
  const aborted = optionalString(value['aborted']);
  if (aborted !== undefined) {
    result.aborted = aborted;
  }
  return result;
}

function msOf(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/** True when some token of `text` hashes to `hash` (labels are tokens). */
function textHasHash(text: string, hash: string): boolean {
  if (hash === '') {
    return false;
  }
  const tokens = text.match(/[A-Za-z0-9_-]{8,}/g) ?? [];
  return tokens.some((token) => sha256Hex(token) === hash);
}

function liveEvents(
  events: readonly DialogueEvent[],
  runId: string,
  profile: 'A' | 'B',
  sinceMs: number | null,
): DialogueEvent[] {
  return events.filter((event) => {
    if (event.run_id !== runId || event.profile !== profile) {
      return false;
    }
    if (sinceMs === null) {
      return true;
    }
    const ts = msOf(event.ts);
    return ts !== null && ts >= sinceMs;
  });
}

function earliestTs(events: readonly DialogueEvent[]): string | null {
  let best: number | null = null;
  let bestTs: string | null = null;
  for (const event of events) {
    const ms = msOf(event.ts);
    if (ms === null) {
      continue;
    }
    if (best === null || ms < best) {
      best = ms;
      bestTs = event.ts;
    }
  }
  return bestTs;
}

function checkEventHash(
  events: readonly DialogueEvent[],
  expected: string,
  label: string,
  reasons: string[],
  inconclusive: string[],
): void {
  if (events.length === 0) {
    reasons.push(`${label}: no journal evidence`);
    return;
  }
  const withHash = events.find((event) => event.text_sha256 !== undefined);
  if (withHash === undefined) {
    inconclusive.push(`${label}: text hash missing from journal`);
    return;
  }
  if (withHash.text_sha256 !== expected) {
    reasons.push(`${label}: text hash mismatch`);
  }
}

function shaOrEmpty(value: string): string {
  return value === '' ? '' : sha256Hex(value);
}

export function verifySessionResume(evidence: ResumeEvidence): ResumeVerifyResult {
  const exp = evidence.expectations;
  const reasons: string[] = [];
  const inconclusive: string[] = [];

  const sinceMs = exp.since !== undefined ? msOf(exp.since) : null;
  if (exp.since === undefined) {
    inconclusive.push('since marker is missing');
  } else if (sinceMs === null) {
    inconclusive.push('since marker is not valid ISO-8601');
  }

  const run = listMessages(evidence.roomDir).filter((m) => m.run_id === exp.runId);
  const questions = run.filter(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const answers = run.filter(
    (m) => m.from === 'B' && m.to === 'A' && m.expects_reply === false && m.reply_to !== null,
  );
  const question: RoomMessage | undefined = questions.length === 1 ? questions[0] : undefined;
  const answer: RoomMessage | undefined = answers.length === 1 ? answers[0] : undefined;

  const qSessionSha = question !== undefined ? sha256Hex(question.session_id) : '';
  const rSessionSha = answer !== undefined ? sha256Hex(answer.session_id) : '';

  const minimalObserved = (): ResumeObserved => ({
    run_id: run[0]?.run_id ?? null,
    message_count: run.length,
    question_mid: question?.mid ?? null,
    answer_mid: answer?.mid ?? null,
    reply_to: answer?.reply_to ?? null,
    question_session_sha256: qSessionSha === '' ? null : qSessionSha,
    answer_session_sha256: rSessionSha === '' ? null : rSessionSha,
    a2_session_sha256: exp.a2SessionIdSha256 === '' ? null : exp.a2SessionIdSha256,
    a1_stream_id_sha256: exp.externalStreamIdA1Sha256 === '' ? null : exp.externalStreamIdA1Sha256,
    a2_stream_id_sha256: exp.externalStreamIdA2Sha256 === '' ? null : exp.externalStreamIdA2Sha256,
    b_stream_id_sha256: exp.externalStreamIdBSha256 === '' ? null : exp.externalStreamIdBSha256,
    stream_a1_equals_a2:
      exp.externalStreamIdA1Sha256 !== '' && exp.externalStreamIdA1Sha256 === exp.externalStreamIdA2Sha256,
    stream_b_independent:
      exp.externalStreamIdBSha256 !== '' && exp.externalStreamIdBSha256 !== exp.externalStreamIdA1Sha256,
    question_ts: question?.ts ?? null,
    answer_ts: answer?.ts ?? null,
    a_send_ts: null,
    b_inbox_ts: null,
    b_send_ts: null,
    a_inbox_ts: null,
    activation_count: exp.activationCount ?? -1,
    a2_final_kind:
      exp.a2FinalResult === undefined || exp.a2FinalResult === null
        ? 'absent'
        : exp.a2FinalResult.kind,
    a1_exit_code: exp.a1ExitCode ?? null,
    b_exit_code: exp.bExitCode ?? null,
    a2_exit_code: exp.a2ExitCode ?? null,
  });

  // Budget exceeded is a proven violation and can never be reverted to PASS.
  if (exp.budgetExceeded === true) {
    return {
      status: 'FAIL',
      ok: false,
      reasons: ['live budget exceeded'],
      inconclusive: [],
      observed: minimalObserved(),
    };
  }
  // R4.2/R6.2: a broken control-label invariant is an ESTABLISHED violation =>
  // FAIL. It can never be reverted to PASS on re-verification.
  if (exp.labelViolation !== undefined && exp.labelViolation !== '') {
    const reasons = [`control-label violation: ${exp.labelViolation}`];
    if (exp.roomLabelResidual === true) {
      reasons.push('the memory label could not be scrubbed from the synthetic room');
    }
    return { status: 'FAIL', ok: false, reasons, inconclusive: [], observed: minimalObserved() };
  }
  // R4.3: an incomplete cleanup is a violation on its own.
  if (exp.roomLabelResidual === true) {
    return {
      status: 'FAIL',
      ok: false,
      reasons: ['the memory label could not be scrubbed from the synthetic room'],
      inconclusive: [],
      observed: minimalObserved(),
    };
  }
  // An incomplete scenario is a blocker, not a violation: INCONCLUSIVE, not PASS.
  if (exp.aborted !== undefined && exp.aborted !== '') {
    return {
      status: 'INCONCLUSIVE',
      ok: false,
      reasons: [],
      inconclusive: [`aborted: ${exp.aborted}`],
      observed: minimalObserved(),
    };
  }

  // --- room structure ---
  if (run.length !== 2) {
    reasons.push(`expected exactly 2 messages in run, found ${run.length}`);
  }
  if (questions.length !== 1) {
    reasons.push(`expected exactly 1 question, found ${questions.length}`);
  }
  if (answers.length !== 1) {
    reasons.push(`expected exactly 1 answer, found ${answers.length}`);
  }

  if (question !== undefined && answer !== undefined) {
    if (answer.reply_to !== question.mid) {
      reasons.push('answer.reply_to does not equal question.mid');
    }
    if (qSessionSha === rSessionSha) {
      reasons.push('question and answer session ids are not independent');
    }
    if (exp.questionMid !== undefined && question.mid !== exp.questionMid) {
      reasons.push('question mid does not match expectation');
    }
    if (exp.answerMid !== undefined && answer.mid !== exp.answerMid) {
      reasons.push('answer mid does not match expectation');
    }

    // Label placement and NON-leakage of the memory label.
    if (!textHasHash(question.text, exp.label2Sha256)) {
      reasons.push('question does not contain label2');
    }
    if (!textHasHash(answer.text, exp.label2Sha256)) {
      reasons.push('answer does not contain label2');
    }
    if (!textHasHash(answer.text, exp.label3Sha256)) {
      reasons.push('answer does not contain label3');
    }
    if (textHasHash(question.text, exp.label1Sha256)) {
      reasons.push('question leaks label1 (memory label)');
    }
    if (textHasHash(answer.text, exp.label1Sha256)) {
      reasons.push('answer leaks label1 (memory label)');
    }
    if (textHasHash(question.text, exp.label3Sha256)) {
      reasons.push('question unexpectedly contains label3');
    }

    const qMs = msOf(question.ts);
    const rMs = msOf(answer.ts);
    if (qMs === null || rMs === null) {
      reasons.push('timestamps are not valid ISO-8601');
    } else if (rMs < qMs) {
      reasons.push('answer timestamp is before the question timestamp');
    }
    if (sinceMs !== null) {
      if (qMs !== null && qMs < sinceMs) {
        reasons.push('question is older than the since marker');
      }
      if (rMs !== null && rMs < sinceMs) {
        reasons.push('answer is older than the since marker');
      }
    }
  }

  // --- external stream identity (R1): A1 == A2 AND B independent ---
  const extA1 = exp.externalStreamIdA1Sha256;
  const extA2 = exp.externalStreamIdA2Sha256;
  const extB = exp.externalStreamIdBSha256;
  if (extA1 === '' || extA2 === '' || extB === '') {
    inconclusive.push('external stream id is missing');
  } else {
    if (extA1 !== extA2) {
      reasons.push('A2 external stream id differs from A1');
    }
    if (extA1 === extB) {
      reasons.push('B external stream id equals A1 (streams are not independent)');
    }
  }
  // Never conflate the external OpenCode stream id with an MCP session id.
  if (
    extA1 !== '' &&
    (extA1 === exp.bSessionIdSha256 || extA1 === exp.a2SessionIdSha256)
  ) {
    inconclusive.push('external stream id equals an MCP session id (namespaces mixed)');
  }

  // --- independent journals ---
  const hasJournalA = existsSync(path.join(evidence.journalA, EVENT_FILE));
  const hasJournalB = existsSync(path.join(evidence.journalB, EVENT_FILE));
  if (!hasJournalA) {
    inconclusive.push('journal A not found');
  }
  if (!hasJournalB) {
    inconclusive.push('journal B not found');
  }
  const evA = liveEvents(readDialogueEvents(evidence.journalA), exp.runId, 'A', sinceMs);
  const evB = liveEvents(readDialogueEvents(evidence.journalB), exp.runId, 'B', sinceMs);
  const aSends = evA.filter((e) => e.event === 'send' && e.result !== 'timeout');
  const aInbox = evA.filter((e) => e.event === 'inbox' && e.result === 'delivered');
  const bInbox = evB.filter((e) => e.event === 'inbox' && e.result === 'delivered');
  const bSends = evB.filter((e) => e.event === 'send' && e.result !== 'timeout');

  if (question !== undefined && answer !== undefined) {
    const aSendQ = aSends.filter((e) => e.mid === question.mid);
    const bInboxQ = bInbox.filter((e) => e.mid === question.mid);
    const bSendR = bSends.filter((e) => e.mid === answer.mid);
    const aInboxR = aInbox.filter((e) => e.mid === answer.mid);

    if (aSends.some((e) => e.mid !== question.mid)) {
      reasons.push('journal A shows more than one question');
    }
    if (bSends.some((e) => e.mid !== answer.mid)) {
      reasons.push('journal B shows more than one answer');
    }
    if (hasJournalA && aSends.some((e) => sha256Hex(e.session_id) !== qSessionSha)) {
      reasons.push('journal A send session id does not match the question session');
    }
    if (hasJournalA && aInbox.some((e) => sha256Hex(e.session_id) !== exp.a2SessionIdSha256)) {
      reasons.push('journal A inbox session id does not match the A2 MCP session');
    }
    if (hasJournalB && evB.some((e) => sha256Hex(e.session_id) !== rSessionSha)) {
      reasons.push('journal B session id does not match the answer session');
    }
    if (answer.session_id !== '' && sha256Hex(answer.session_id) !== exp.bSessionIdSha256) {
      reasons.push('answer session id does not match expectation');
    }

    if (hasJournalA) {
      checkEventHash(aSendQ, question.text_sha256, 'journal A send (question)', reasons, inconclusive);
      checkEventHash(aInboxR, answer.text_sha256, 'journal A inbox (answer)', reasons, inconclusive);
    }
    if (hasJournalB) {
      checkEventHash(bInboxQ, question.text_sha256, 'journal B inbox (question)', reasons, inconclusive);
      checkEventHash(bSendR, answer.text_sha256, 'journal B send (answer)', reasons, inconclusive);
    }

    // Sequence A1.send(Q) <= B.inbox(Q) <= B.send(R) <= A2.inbox(R).
    const tASend = msOf(earliestTs(aSendQ));
    const tBInbox = msOf(earliestTs(bInboxQ));
    const tBSend = msOf(earliestTs(bSendR));
    const tAInbox = msOf(earliestTs(aInboxR));
    if (tASend !== null && tBInbox !== null && tBInbox < tASend) {
      reasons.push('sequence: B received the question before A sent it');
    }
    if (tBInbox !== null && tBSend !== null && tBSend < tBInbox) {
      reasons.push('sequence: B answered before receiving the question');
    }
    if (tBSend !== null && tAInbox !== null && tAInbox < tBSend) {
      reasons.push('sequence: A2 received the answer before B sent it');
    }
  }

  // --- activation (exactly one, bound to participant A) ---
  const activations: ActivationRecord[] = listActivations(evidence.activationDir, exp.runId);
  const activationCount = evidence.activationDir !== '' ? activations.length : exp.activationCount;
  if (activationCount === undefined) {
    inconclusive.push('activation count is unknown');
  } else if (activationCount !== 1) {
    reasons.push(`expected exactly 1 activation, found ${activationCount}`);
  }
  if (activations.length === 1) {
    const only = activations[0] as ActivationRecord;
    if (only.profile !== 'A') {
      reasons.push('activation is bound to the wrong participant pid');
    }
    if (answer !== undefined && only.answer_mid !== answer.mid) {
      reasons.push('activation is bound to the wrong answer mid');
    }
  }

  // --- A2 final structured result (confirmed, tagged only) ---
  const fr = exp.a2FinalResult;
  if (fr === undefined || fr === null || fr.kind === 'missing') {
    inconclusive.push('A2 final structured result could not be extracted');
  } else if (fr.kind === 'error') {
    reasons.push(`A2 reported an explicit final error: ${fr.markers.join(',')}`);
  } else if (fr.kind === 'unknown') {
    inconclusive.push(`A2 final result is unconfirmed: ${fr.reason}`);
  } else if (fr.kind === 'ambiguous') {
    inconclusive.push(`A2 final result is ambiguous: ${fr.reason}`);
  } else {
    // R4.1: a control label detected in the conclusion is a violation. The raw
    // label is never persisted — the stand redacts it and stores only this flag.
    if (exp.a2ConclusionLabelLeak === true) {
      reasons.push('A2 conclusion leaked a control label (redacted before storage)');
    }
    if (question !== undefined && fr.result.questionMid !== question.mid) {
      reasons.push('A2 final result question_mid mismatch');
    }
    if (answer !== undefined && fr.result.answerMid !== answer.mid) {
      reasons.push('A2 final result answer_mid mismatch');
    }
    if (fr.result.label1Sha256 !== exp.label1Sha256) {
      reasons.push('A2 final result label1 (memory) mismatch');
    }
    if (fr.result.label2Sha256 !== exp.label2Sha256) {
      reasons.push('A2 final result label2 mismatch');
    }
    if (fr.result.label3Sha256 !== exp.label3Sha256) {
      reasons.push('A2 final result label3 mismatch');
    }
    if (fr.result.conclusion.trim() === '') {
      reasons.push('A2 final result has no conclusion');
    }
    // R4: the persisted conclusion must never carry a control label.
    if (textHasHash(fr.result.conclusion, exp.label1Sha256)) {
      reasons.push('A2 conclusion leaks label1 (memory label)');
    }
    if (textHasHash(fr.result.conclusion, exp.label2Sha256)) {
      reasons.push('A2 conclusion leaks label2');
    }
    if (textHasHash(fr.result.conclusion, exp.label3Sha256)) {
      reasons.push('A2 conclusion leaks label3');
    }
  }

  // --- exit codes (budget was already handled above) ---
  const exits: ReadonlyArray<readonly [string, number | null | undefined]> = [
    ['A1', exp.a1ExitCode],
    ['B', exp.bExitCode],
    ['A2', exp.a2ExitCode],
  ];
  for (const [label, code] of exits) {
    if (code === undefined || code === null) {
      inconclusive.push(`${label} exit code is unknown`);
    } else if (code !== 0) {
      reasons.push(`${label} exited with code ${code}`);
    }
  }

  const status: ResumeStatus =
    reasons.length > 0 ? 'FAIL' : inconclusive.length > 0 ? 'INCONCLUSIVE' : 'PASS';

  const base = minimalObserved();
  return {
    status,
    ok: status === 'PASS',
    reasons,
    inconclusive,
    observed: {
      ...base,
      a_send_ts: earliestTs(aSends),
      b_inbox_ts: earliestTs(bInbox),
      b_send_ts: earliestTs(bSends),
      a_inbox_ts: earliestTs(aInbox),
      question_session_sha256: qSessionSha === '' ? null : qSessionSha,
      answer_session_sha256: rSessionSha === '' ? null : rSessionSha,
    },
  };
}

/** Hash an external identifier for storage in evidence (R4). */
export function hashIdentifier(value: string): string {
  return shaOrEmpty(value);
}

/** True when a control label (by its SHA-256) appears as a token of `text`. */
export function textContainsLabel(text: string, labelSha256: string): boolean {
  return textHasHash(text, labelSha256);
}

/** True when `conclusion` carries any of the given control labels (R4.1). */
export function conclusionLeaksLabel(conclusion: string, labelHashes: readonly string[]): boolean {
  return labelHashes.some((hash) => textHasHash(conclusion, hash));
}

/**
 * R4.2/R6.2 · True when the RAW control label appears ANYWHERE in `text`,
 * regardless of surrounding characters (prefix, suffix, letters glued on both
 * sides, no separators). Callers hold the raw labels in memory; stored artifacts
 * keep only hashes. Never log or persist the matched label.
 */
export function textContainsRawLabel(text: string, label: string): boolean {
  return label !== '' && text.includes(label);
}

/** True when `text` contains ANY of the given RAW control labels (R4.2/R6.2). */
export function textLeaksAnyRawLabel(text: string, labels: readonly string[]): boolean {
  return labels.some((label) => textContainsRawLabel(text, label));
}
