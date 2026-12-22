/**
 * ARCH-003.3 · session-resume verifier (diagnostics only).
 *
 * Verifies ONE resume run from independent evidence, never from free text:
 *
 *   1. the shared room: exactly one question Q (A -> B) and one linked answer R
 *      (B -> A, reply_to = Q.mid);
 *   2. label placement and NON-leakage: label2 rides in Q, label3 rides in R,
 *      and the memory label (label1) must NOT appear in Q or R;
 *   3. the external OpenCode stream id: A2 must continue the SAME stream as A1
 *      (a mismatch forbids PASS); the MCP session id may legitimately change
 *      between the two client launches;
 *   4. the independent journals of A and B: the live sequence
 *      A1.send(Q) -> B.inbox(Q) -> B.send(R) -> A2.inbox(R), with text hashes
 *      matching the room in both directions;
 *   5. A2's FINAL STRUCTURED RESULT (both mids, three label hashes, a short
 *      conclusion) classified from stdout in memory;
 *   6. exactly ONE activation for (run_id, A, R.mid), bound to participant A;
 *   7. process exit codes and a persisted budget-exceeded flag.
 *
 * Status is `PASS` only when every check holds, `FAIL` on any contradiction,
 * `INCONCLUSIVE` when evidence is missing or cannot be reliably extracted.
 *
 * Labels are never stored raw: only their SHA-256 is kept, and membership in a
 * message is checked by hashing the message's own tokens. This is NOT a defence
 * against a process with full machine access.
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
 * Classification of A2's stdout. `ok` carries the single structured result;
 * `error` is an explicit final error (MCP_UNAVAILABLE / TIMEOUT) and excludes
 * PASS; `ambiguous` is several distinct results; `missing` is none.
 */
export type A2FinalClass =
  | { readonly kind: 'ok'; readonly result: A2FinalResult }
  | { readonly kind: 'error'; readonly markers: readonly string[] }
  | { readonly kind: 'ambiguous'; readonly reason: string }
  | { readonly kind: 'missing' };

export interface ResumeExpectations {
  readonly runId: string;
  readonly externalStreamIdA1: string;
  readonly externalStreamIdA2: string;
  readonly bSessionId: string;
  readonly a2SessionId: string;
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
  readonly question_session_id: string | null;
  readonly answer_session_id: string | null;
  readonly reply_to: string | null;
  readonly a1_stream_id: string | null;
  readonly a2_stream_id: string | null;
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

function parseA2ResultEvidence(value: unknown): A2FinalResult | null {
  if (!isRecord(value)) {
    return null;
  }
  const conclusion = typeof value['conclusion'] === 'string' ? value['conclusion'] : '';
  // Raw-label shape, as emitted by A2 on stdout.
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

/**
 * Classify A2's stdout:
 * - an explicit error marker (MCP_UNAVAILABLE/TIMEOUT) anywhere => `error`
 *   (this excludes PASS even if a structured result is also present);
 * - exactly one distinct structured result => `ok`;
 * - several distinct results => `ambiguous`;
 * - none => `missing`.
 * Benign service output after the answer is ignored.
 */
export function classifyA2Result(stdout: string): A2FinalClass {
  const results: A2FinalResult[] = [];
  const seen = new Set<string>();
  const markers = new Set<string>();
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
    if (line[0] !== '{') {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const evidence = parseA2ResultEvidence(parsed);
    if (evidence !== null) {
      const key = JSON.stringify(evidence);
      if (!seen.has(key)) {
        seen.add(key);
        results.push(evidence);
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
  return { kind: 'missing' };
}

/** Extract A2's final structured result, or null when not reliably extractable. */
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
 * ASSUMPTION (recorded in the report): the concrete `opencode run --format json`
 * schema is unverified. This tolerant reader accepts a string under any of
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

/** Read the MCP `start` events from one journal (pid/ppid only, no argv). */
export function readMcpStarts(journalDir: string): McpStart[] {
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
    if (!isRecord(parsed) || parsed['event'] !== 'start') {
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
  const externalStreamIdA1 = value['externalStreamIdA1'];
  const externalStreamIdA2 = value['externalStreamIdA2'];
  const bSessionId = value['bSessionId'];
  const a2SessionId = value['a2SessionId'];
  const label1Sha256 = value['label1Sha256'];
  const label2Sha256 = value['label2Sha256'];
  const label3Sha256 = value['label3Sha256'];
  if (
    typeof runId !== 'string' ||
    typeof externalStreamIdA1 !== 'string' ||
    typeof externalStreamIdA2 !== 'string' ||
    typeof bSessionId !== 'string' ||
    typeof a2SessionId !== 'string' ||
    typeof label1Sha256 !== 'string' ||
    typeof label2Sha256 !== 'string' ||
    typeof label3Sha256 !== 'string'
  ) {
    return null;
  }
  const result: {
    runId: string;
    externalStreamIdA1: string;
    externalStreamIdA2: string;
    bSessionId: string;
    a2SessionId: string;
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
    aborted?: string;
  } = {
    runId,
    externalStreamIdA1,
    externalStreamIdA2,
    bSessionId,
    a2SessionId,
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

  const minimalObserved = (): ResumeObserved => ({
    run_id: run[0]?.run_id ?? null,
    message_count: run.length,
    question_mid: question?.mid ?? null,
    answer_mid: answer?.mid ?? null,
    question_session_id: question?.session_id ?? null,
    answer_session_id: answer?.session_id ?? null,
    reply_to: answer?.reply_to ?? null,
    a1_stream_id: exp.externalStreamIdA1 === '' ? null : exp.externalStreamIdA1,
    a2_stream_id: exp.externalStreamIdA2 === '' ? null : exp.externalStreamIdA2,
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
    if (question.session_id === answer.session_id) {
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

  // --- external stream identity (mandatory) ---
  if (exp.externalStreamIdA1 === '' || exp.externalStreamIdA2 === '') {
    inconclusive.push('external stream id is missing');
  } else if (exp.externalStreamIdA1 !== exp.externalStreamIdA2) {
    reasons.push('A2 external stream id differs from A1');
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
    if (hasJournalA && aSends.some((e) => e.session_id !== question.session_id)) {
      reasons.push('journal A send session id does not match the question session');
    }
    if (hasJournalA && aInbox.some((e) => e.session_id !== exp.a2SessionId)) {
      reasons.push('journal A inbox session id does not match the A2 MCP session');
    }
    if (hasJournalB && evB.some((e) => e.session_id !== answer.session_id)) {
      reasons.push('journal B session id does not match the answer session');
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

  // --- A2 final structured result ---
  const fr = exp.a2FinalResult;
  if (fr === undefined || fr === null || fr.kind === 'missing') {
    inconclusive.push('A2 final structured result could not be extracted');
  } else if (fr.kind === 'error') {
    reasons.push(`A2 reported an explicit final error: ${fr.markers.join(',')}`);
  } else if (fr.kind === 'ambiguous') {
    inconclusive.push(`A2 final result is ambiguous: ${fr.reason}`);
  } else {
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

  return {
    status,
    ok: status === 'PASS',
    reasons,
    inconclusive,
    observed: {
      run_id: run[0]?.run_id ?? null,
      message_count: run.length,
      question_mid: question?.mid ?? null,
      answer_mid: answer?.mid ?? null,
      question_session_id: question?.session_id ?? null,
      answer_session_id: answer?.session_id ?? null,
      reply_to: answer?.reply_to ?? null,
      a1_stream_id: exp.externalStreamIdA1 === '' ? null : exp.externalStreamIdA1,
      a2_stream_id: exp.externalStreamIdA2 === '' ? null : exp.externalStreamIdA2,
      question_ts: question?.ts ?? null,
      answer_ts: answer?.ts ?? null,
      a_send_ts: earliestTs(aSends),
      b_inbox_ts: earliestTs(bInbox),
      b_send_ts: earliestTs(bSends),
      a_inbox_ts: earliestTs(aInbox),
      activation_count: activationCount ?? -1,
      a2_final_kind: fr === undefined || fr === null ? 'absent' : fr.kind,
      a1_exit_code: exp.a1ExitCode ?? null,
      b_exit_code: exp.bExitCode ?? null,
      a2_exit_code: exp.a2ExitCode ?? null,
    },
  };
}
