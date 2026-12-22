/**
 * ARCH-003.2 · dialogue exchange verifier (diagnostics only).
 *
 * Verifies ONE run from independent evidence, never from free-text presence:
 *
 *   1. the shared room: exactly one question (A -> B) and one linked answer
 *      (B -> A), with distinct session ids, matching text hashes and times;
 *   2. the INDEPENDENT journals of A and B: the live sequence
 *      A.send(Q) -> B.inbox(Q) -> B.send(R) -> A.inbox(R), filtered to the run
 *      and to the live window (preflight excluded via `since`); each event's
 *      text hash must match the corresponding room message (both directions);
 *   3. A's FINAL STRUCTURED RESULT, classified from stdout in memory: an
 *      explicit final error (MCP_UNAVAILABLE/TIMEOUT) excludes PASS, several
 *      distinct results or an unparseable result are INCONCLUSIVE;
 *   4. process exit codes, and a persisted budget-exceeded flag.
 *
 * Status is `PASS` only when every check holds, `FAIL` on any contradiction,
 * and `INCONCLUSIVE` when evidence is missing or cannot be reliably extracted.
 *
 * Labels are never stored raw: only their SHA-256 is kept, and membership in a
 * message is checked by hashing the message's own tokens. This is NOT a defence
 * against a process with full machine access.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { EVENT_FILE, sha256Hex } from './journal.js';
import { listMessages, type RoomMessage } from './room.js';

/** A's final structured result, reduced to ids and label hashes. */
export interface FinalResultEvidence {
  readonly questionMid: string;
  readonly answerMid: string;
  readonly labelASha256: string;
  readonly labelBSha256: string;
}

/**
 * Classification of A's stdout. `ok` carries the single structured result;
 * `error` is an explicit final error (MCP_UNAVAILABLE / TIMEOUT) and excludes
 * PASS; `ambiguous` is several distinct results; `missing` is none.
 */
export type FinalResultClass =
  | { readonly kind: 'ok'; readonly result: FinalResultEvidence }
  | { readonly kind: 'error'; readonly markers: readonly string[] }
  | { readonly kind: 'ambiguous'; readonly reason: string }
  | { readonly kind: 'missing' };

export interface DialogueExpectations {
  readonly runId: string;
  readonly aSessionId: string;
  readonly bSessionId: string;
  readonly aLabelSha256: string;
  readonly bLabelSha256: string;
  /** ISO-8601 UTC marker: events/records older than it are outside the live run. */
  readonly since?: string;
  readonly aExitCode?: number | null;
  readonly bExitCode?: number | null;
  readonly aFinalResult?: FinalResultClass | null;
  /** True when the live run exceeded its time budget (cannot be reverted). */
  readonly budgetExceeded?: boolean;
  readonly questionMid?: string;
  readonly answerMid?: string;
}

export interface DialogueEvidence {
  readonly roomDir: string;
  readonly journalA: string;
  readonly journalB: string;
  readonly expectations: DialogueExpectations;
}

export type DialogueStatus = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

export interface DialogueObserved {
  readonly run_id: string | null;
  readonly message_count: number;
  readonly question_mid: string | null;
  readonly answer_mid: string | null;
  readonly question_session_id: string | null;
  readonly answer_session_id: string | null;
  readonly reply_to: string | null;
  readonly question_ts: string | null;
  readonly answer_ts: string | null;
  readonly question_text_sha256: string | null;
  readonly answer_text_sha256: string | null;
  readonly a_send_ts: string | null;
  readonly b_inbox_ts: string | null;
  readonly b_send_ts: string | null;
  readonly a_inbox_ts: string | null;
  readonly a_final_kind: string;
  readonly a_exit_code: number | null;
  readonly b_exit_code: number | null;
}

export interface DialogueVerifyResult {
  readonly status: DialogueStatus;
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly inconclusive: readonly string[];
  readonly observed: DialogueObserved;
}

/** One technical journal event (obfuscated: ids, text hash, result, timing). */
export interface DialogueEvent {
  readonly ts: string;
  readonly event: string;
  readonly profile: string;
  readonly session_id: string;
  readonly run_id: string;
  readonly mid: string;
  readonly result: string;
  readonly text_sha256?: string;
  readonly waited_ms?: number;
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

function parseFinalResultEvidence(value: unknown): FinalResultEvidence | null {
  if (!isRecord(value)) {
    return null;
  }
  const questionMid = value['questionMid'];
  const answerMid = value['answerMid'];
  const labelASha256 = value['labelASha256'];
  const labelBSha256 = value['labelBSha256'];
  if (
    typeof questionMid === 'string' &&
    typeof answerMid === 'string' &&
    typeof labelASha256 === 'string' &&
    typeof labelBSha256 === 'string'
  ) {
    return { questionMid, answerMid, labelASha256, labelBSha256 };
  }
  return null;
}

function parseFinalResultClass(value: unknown): FinalResultClass | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const kind = value['kind'];
  if (kind === 'missing') {
    return { kind: 'missing' };
  }
  if (kind === 'ok') {
    const result = parseFinalResultEvidence(value['result']);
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
export function parseExpectations(value: unknown): DialogueExpectations | null {
  if (!isRecord(value)) {
    return null;
  }
  const runId = value['runId'];
  const aSessionId = value['aSessionId'];
  const bSessionId = value['bSessionId'];
  const aLabelSha256 = value['aLabelSha256'];
  const bLabelSha256 = value['bLabelSha256'];
  if (
    typeof runId !== 'string' ||
    typeof aSessionId !== 'string' ||
    typeof bSessionId !== 'string' ||
    typeof aLabelSha256 !== 'string' ||
    typeof bLabelSha256 !== 'string'
  ) {
    return null;
  }
  const result: {
    runId: string;
    aSessionId: string;
    bSessionId: string;
    aLabelSha256: string;
    bLabelSha256: string;
    since?: string;
    aExitCode?: number | null;
    bExitCode?: number | null;
    aFinalResult?: FinalResultClass | null;
    budgetExceeded?: boolean;
    questionMid?: string;
    answerMid?: string;
  } = { runId, aSessionId, bSessionId, aLabelSha256, bLabelSha256 };

  const since = optionalString(value['since']);
  if (since !== undefined) {
    result.since = since;
  }
  const aExitCode = optionalExitCode(value['aExitCode']);
  if (aExitCode !== undefined) {
    result.aExitCode = aExitCode;
  }
  const bExitCode = optionalExitCode(value['bExitCode']);
  if (bExitCode !== undefined) {
    result.bExitCode = bExitCode;
  }
  if ('aFinalResult' in value && value['aFinalResult'] !== null) {
    const aFinalResult = parseFinalResultClass(value['aFinalResult']);
    if (aFinalResult !== undefined) {
      result.aFinalResult = aFinalResult;
    }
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
  return result;
}

const ERROR_MARKER_RE = /\b(MCP_UNAVAILABLE|TIMEOUT)\b/;

/**
 * Classify A's stdout:
 * - an explicit error marker (MCP_UNAVAILABLE/TIMEOUT) anywhere => `error`
 *   (this excludes PASS even if a structured result is also present);
 * - exactly one distinct structured result => `ok`;
 * - several distinct results => `ambiguous`;
 * - none => `missing`.
 * Benign service output after the answer is ignored.
 */
export function classifyFinalResult(stdout: string): FinalResultClass {
  const results: FinalResultEvidence[] = [];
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
    if (!isRecord(parsed)) {
      continue;
    }
    const questionMid = parsed['question_mid'];
    const answerMid = parsed['answer_mid'];
    const labelA = parsed['label_a'];
    const labelB = parsed['label_b'];
    if (
      typeof questionMid === 'string' &&
      typeof answerMid === 'string' &&
      typeof labelA === 'string' &&
      typeof labelB === 'string'
    ) {
      const evidence: FinalResultEvidence = {
        questionMid,
        answerMid,
        labelASha256: sha256Hex(labelA),
        labelBSha256: sha256Hex(labelB),
      };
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
    return { kind: 'ok', result: results[0] as FinalResultEvidence };
  }
  if (results.length > 1) {
    return { kind: 'ambiguous', reason: 'multiple distinct structured results' };
  }
  return { kind: 'missing' };
}

/**
 * Extract A's FINAL STRUCTURED RESULT, or null when it cannot be reliably
 * extracted (an explicit error, ambiguity or absence).
 */
export function parseFinalResult(stdout: string): FinalResultEvidence | null {
  const classified = classifyFinalResult(stdout);
  return classified.kind === 'ok' ? classified.result : null;
}

/** Read and validate the obfuscated events from one process journal. */
export function readDialogueEvents(journalDir: string): DialogueEvent[] {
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
  const out: DialogueEvent[] = [];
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
    if (!isRecord(parsed)) {
      continue;
    }
    const ts = parsed['ts'];
    const event = parsed['event'];
    const profile = parsed['profile'];
    const sessionId = parsed['session_id'];
    const runId = parsed['run_id'];
    const mid = parsed['mid'];
    const result = parsed['result'];
    if (
      typeof ts !== 'string' ||
      typeof event !== 'string' ||
      typeof profile !== 'string' ||
      typeof sessionId !== 'string' ||
      typeof runId !== 'string' ||
      typeof mid !== 'string' ||
      typeof result !== 'string'
    ) {
      continue;
    }
    const textSha256 = parsed['text_sha256'];
    const waitedMs = parsed['waited_ms'];
    out.push({
      ts,
      event,
      profile,
      session_id: sessionId,
      run_id: runId,
      mid,
      result,
      ...(typeof textSha256 === 'string' ? { text_sha256: textSha256 } : {}),
      ...(typeof waitedMs === 'number' ? { waited_ms: waitedMs } : {}),
    });
  }
  return out;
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

/** Compare an event group's recorded text hash with the room message. */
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

export function verifyDialogueExchange(evidence: DialogueEvidence): DialogueVerifyResult {
  const exp = evidence.expectations;
  const reasons: string[] = [];
  const inconclusive: string[] = [];

  const run = listMessages(evidence.roomDir).filter((m) => m.run_id === exp.runId);
  const questions = run.filter(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const answers = run.filter(
    (m) => m.from === 'B' && m.to === 'A' && m.expects_reply === false && m.reply_to !== null,
  );
  const question: RoomMessage | undefined = questions[0];
  const answer: RoomMessage | undefined = answers[0];

  const sinceMs = exp.since !== undefined ? msOf(exp.since) : null;
  if (exp.since === undefined) {
    inconclusive.push('since marker is missing');
  } else if (sinceMs === null) {
    inconclusive.push('since marker is not valid ISO-8601');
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
  if (exp.aSessionId === exp.bSessionId) {
    reasons.push('session ids are not independent');
  }
  if (exp.aLabelSha256 === '' || exp.bLabelSha256 === '') {
    inconclusive.push('label hashes are missing');
  }

  if (question !== undefined && answer !== undefined) {
    if (answer.reply_to !== question.mid) {
      reasons.push('answer.reply_to does not equal question.mid');
    }
    if (question.session_id !== exp.aSessionId) {
      reasons.push('question session id does not match expectation');
    }
    if (answer.session_id !== exp.bSessionId) {
      reasons.push('answer session id does not match expectation');
    }
    if (exp.questionMid !== undefined && question.mid !== exp.questionMid) {
      reasons.push('question mid does not match expectation');
    }
    if (exp.answerMid !== undefined && answer.mid !== exp.answerMid) {
      reasons.push('answer mid does not match expectation');
    }
    if (!textHasHash(question.text, exp.aLabelSha256)) {
      reasons.push('question does not contain A label');
    }
    if (!textHasHash(answer.text, exp.aLabelSha256)) {
      reasons.push('answer does not contain A label');
    }
    if (!textHasHash(answer.text, exp.bLabelSha256)) {
      reasons.push('answer does not contain B label');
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

  // --- independent journals ---
  const journalAFile = path.join(evidence.journalA, EVENT_FILE);
  const journalBFile = path.join(evidence.journalB, EVENT_FILE);
  const hasJournalA = existsSync(journalAFile);
  const hasJournalB = existsSync(journalBFile);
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

  // Session ids from the processes (independent evidence) must match the room.
  if (question !== undefined && evA.some((e) => e.session_id !== question.session_id)) {
    reasons.push('journal A session id does not match the question session');
  }
  if (answer !== undefined && evB.some((e) => e.session_id !== answer.session_id)) {
    reasons.push('journal B session id does not match the answer session');
  }

  if (question !== undefined && answer !== undefined) {
    const aSendQ = aSends.filter((e) => e.mid === question.mid);
    const bInboxQ = bInbox.filter((e) => e.mid === question.mid);
    const bSendR = bSends.filter((e) => e.mid === answer.mid);
    const aInboxR = aInbox.filter((e) => e.mid === answer.mid);

    // No second question/answer under a different mid.
    if (aSends.some((e) => e.mid !== question.mid)) {
      reasons.push('journal A shows more than one question');
    }
    if (bSends.some((e) => e.mid !== answer.mid)) {
      reasons.push('journal B shows more than one answer');
    }

    // Delivery integrity: the recorded text hash must match the room message
    // in BOTH directions. Only enforced when the journal file exists; a missing
    // journal is INCONCLUSIVE, not FAIL.
    if (hasJournalA) {
      checkEventHash(aSendQ, question.text_sha256, 'journal A send (question)', reasons, inconclusive);
      checkEventHash(aInboxR, answer.text_sha256, 'journal A inbox (answer)', reasons, inconclusive);
    }
    if (hasJournalB) {
      checkEventHash(bInboxQ, question.text_sha256, 'journal B inbox (question)', reasons, inconclusive);
      checkEventHash(bSendR, answer.text_sha256, 'journal B send (answer)', reasons, inconclusive);
    }

    // Sequence A.send(Q) <= B.inbox(Q) <= B.send(R) <= A.inbox(R).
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
      reasons.push('sequence: A received the answer before B sent it');
    }
  }

  // --- A final structured result ---
  const fr = exp.aFinalResult;
  if (fr === undefined || fr === null || fr.kind === 'missing') {
    inconclusive.push('A final structured result could not be extracted');
  } else if (fr.kind === 'error') {
    reasons.push(`A reported an explicit final error: ${fr.markers.join(',')}`);
  } else if (fr.kind === 'ambiguous') {
    inconclusive.push(`A final result is ambiguous: ${fr.reason}`);
  } else {
    if (question !== undefined && fr.result.questionMid !== question.mid) {
      reasons.push('A final result question_mid mismatch');
    }
    if (answer !== undefined && fr.result.answerMid !== answer.mid) {
      reasons.push('A final result answer_mid mismatch');
    }
    if (fr.result.labelASha256 !== exp.aLabelSha256) {
      reasons.push('A final result label_a mismatch');
    }
    if (fr.result.labelBSha256 !== exp.bLabelSha256) {
      reasons.push('A final result label_b mismatch');
    }
  }

  // --- exit codes and budget ---
  if (exp.budgetExceeded === true) {
    reasons.push('live budget exceeded');
  }
  if (exp.aExitCode === undefined || exp.aExitCode === null) {
    inconclusive.push('A exit code is unknown');
  } else if (exp.aExitCode !== 0) {
    reasons.push(`A exited with code ${exp.aExitCode}`);
  }
  if (exp.bExitCode === undefined || exp.bExitCode === null) {
    inconclusive.push('B exit code is unknown');
  } else if (exp.bExitCode !== 0) {
    reasons.push(`B exited with code ${exp.bExitCode}`);
  }

  const status: DialogueStatus =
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
      question_ts: question?.ts ?? null,
      answer_ts: answer?.ts ?? null,
      question_text_sha256: question?.text_sha256 ?? null,
      answer_text_sha256: answer?.text_sha256 ?? null,
      a_send_ts: earliestTs(aSends),
      b_inbox_ts: earliestTs(bInbox),
      b_send_ts: earliestTs(bSends),
      a_inbox_ts: earliestTs(aInbox),
      a_final_kind: fr === undefined || fr === null ? 'absent' : fr.kind,
      a_exit_code: exp.aExitCode ?? null,
      b_exit_code: exp.bExitCode ?? null,
    },
  };
}
