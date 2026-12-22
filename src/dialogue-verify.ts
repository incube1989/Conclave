/**
 * ARCH-003.2 · dialogue exchange verifier (diagnostics only).
 *
 * Correlates the shared room with the expectations of one run: exactly one
 * question (A -> B) and one linked answer (B -> A), independent session ids,
 * the A/B labels proving the data path, and numerically ordered timestamps.
 *
 * It is NOT a defence against a process with full machine access — labels
 * prove the data path within a diagnostic run, nothing more. The verifier
 * reads labels only from a local expectations file, never writing them to
 * Reports/ or journals.
 */
import { listMessages } from './room.js';

export interface DialogueExpectations {
  readonly runId: string;
  readonly aSessionId: string;
  readonly bSessionId: string;
  readonly aLabel: string;
  readonly bLabel: string;
  readonly questionMid?: string;
  readonly answerMid?: string;
  readonly aFinalText?: string;
  /** Optional ISO-8601 UTC marker; records older than it are stale. */
  readonly since?: string;
}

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
}

export interface DialogueVerifyResult {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly observed: DialogueObserved;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  const aLabel = value['aLabel'];
  const bLabel = value['bLabel'];
  if (
    typeof runId !== 'string' ||
    typeof aSessionId !== 'string' ||
    typeof bSessionId !== 'string' ||
    typeof aLabel !== 'string' ||
    typeof bLabel !== 'string'
  ) {
    return null;
  }
  const questionMid = value['questionMid'];
  const answerMid = value['answerMid'];
  const aFinalText = value['aFinalText'];
  const since = value['since'];
  const result: {
    runId: string;
    aSessionId: string;
    bSessionId: string;
    aLabel: string;
    bLabel: string;
    questionMid?: string;
    answerMid?: string;
    aFinalText?: string;
    since?: string;
  } = { runId, aSessionId, bSessionId, aLabel, bLabel };
  if (typeof questionMid === 'string') {
    result.questionMid = questionMid;
  }
  if (typeof answerMid === 'string') {
    result.answerMid = answerMid;
  }
  if (typeof aFinalText === 'string') {
    result.aFinalText = aFinalText;
  }
  if (typeof since === 'string') {
    result.since = since;
  }
  return result;
}

/** Compare two ISO-8601 UTC timestamps numerically (ms). */
function msOf(iso: string | null): number | null {
  if (iso === null) {
    return null;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function verifyDialogue(roomDir: string, exp: DialogueExpectations): DialogueVerifyResult {
  const reasons: string[] = [];
  const run = listMessages(roomDir).filter((m) => m.run_id === exp.runId);
  const questions = run.filter(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const answers = run.filter(
    (m) => m.from === 'B' && m.to === 'A' && m.expects_reply === false && m.reply_to !== null,
  );
  const question = questions[0];
  const answer = answers[0];

  if (run.length !== 2) {
    reasons.push(`expected exactly 2 messages in run, found ${run.length}`);
  }
  if (questions.length !== 1) {
    reasons.push(`expected exactly 1 question, found ${questions.length}`);
  }
  if (answers.length !== 1) {
    reasons.push(`expected exactly 1 answer, found ${answers.length}`);
  }
  if (exp.aLabel.trim() === '' || exp.bLabel.trim() === '') {
    reasons.push('labels must be non-empty');
  }
  if (exp.aSessionId === exp.bSessionId) {
    reasons.push('session ids are not independent');
  }

  if (question !== undefined && answer !== undefined) {
    if (answer.reply_to !== question.mid) {
      reasons.push('answer.reply_to does not equal question.mid');
    }
    if (question.session_id !== exp.aSessionId) {
      reasons.push('question session id does not match A');
    }
    if (answer.session_id !== exp.bSessionId) {
      reasons.push('answer session id does not match B');
    }
    if (exp.questionMid !== undefined && question.mid !== exp.questionMid) {
      reasons.push('question mid does not match expectation');
    }
    if (exp.answerMid !== undefined && answer.mid !== exp.answerMid) {
      reasons.push('answer mid does not match expectation');
    }
    if (!question.text.includes(exp.aLabel)) {
      reasons.push('question does not contain A label');
    }
    if (!answer.text.includes(exp.aLabel)) {
      reasons.push('answer does not contain A label');
    }
    if (!answer.text.includes(exp.bLabel)) {
      reasons.push('answer does not contain B label');
    }
    const qMs = msOf(question.ts);
    const rMs = msOf(answer.ts);
    if (qMs === null || rMs === null) {
      reasons.push('timestamps are not valid ISO-8601');
    } else if (rMs < qMs) {
      reasons.push('answer timestamp is before the question timestamp');
    }
    if (exp.since !== undefined) {
      const sinceMs = msOf(exp.since);
      if (sinceMs === null) {
        reasons.push('since marker is not valid ISO-8601');
      } else {
        if (qMs !== null && qMs < sinceMs) {
          reasons.push('question is older than the since marker');
        }
        if (rMs !== null && rMs < sinceMs) {
          reasons.push('answer is older than the since marker');
        }
      }
    }
    if (exp.aFinalText !== undefined) {
      for (const [name, needle] of [
        ['question mid', question.mid],
        ['answer mid', answer.mid],
        ['A label', exp.aLabel],
        ['B label', exp.bLabel],
      ] as const) {
        if (!exp.aFinalText.includes(needle)) {
          reasons.push(`A final result does not contain ${name}`);
        }
      }
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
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
    },
  };
}
