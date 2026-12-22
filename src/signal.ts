/**
 * ARCH-003.3 · external observer and single-activation for session resume.
 *
 * After A1 ends, an EXTERNAL observer (this module, driven by the stand) watches
 * the shared room for the linked answer R — no model is invoked to check the
 * mail. Two races must both work:
 *
 *   - R already published before the observer subscribes (compensated by the
 *     first synchronous read);
 *   - R appears after the observer subscribes (caught by the poll loop).
 *
 * Activation is the right to run A2 exactly once for (run_id, A, R.mid). It is
 * reserved ATOMICALLY with an exclusive file create BEFORE spawning A2, so a
 * repeated or concurrent signal cannot launch a second A2 and cannot spend
 * quota twice.
 *
 * This is stand-only diagnostics, not a product queue.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { listMessages, type RoomMessage } from './room.js';

/** Sub-directory (under the run dir) holding activation reservations. */
export const ACTIVATION_DIR_NAME = 'activations';
/** File suffix for activation records. */
export const ACTIVATION_SUFFIX = '.json';

export interface AnswerLookup {
  /** The single valid linked answer, or null. */
  readonly answer: RoomMessage | null;
  /** The single question it must link to, or null. */
  readonly question: RoomMessage | null;
}

/**
 * Find the single valid linked answer for a run: a B -> A record with
 * `reply_to` equal to the run's one question mid. A foreign run, a record not
 * addressed to A, a "general" record, or an answer whose question is missing
 * (premature R) yields `answer: null`.
 */
export function findAnswer(roomDir: string, runId: string): AnswerLookup {
  const run = listMessages(roomDir).filter((m) => m.run_id === runId);
  const questions = run.filter(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const question: RoomMessage | null = questions.length === 1 ? (questions[0] as RoomMessage) : null;
  if (question === null) {
    // No single question => no valid signal (a "premature" R does not trigger).
    return { answer: null, question };
  }
  // Only an answer LINKED to this question counts; a stray answer whose reply_to
  // points elsewhere is a foreign record and never triggers a wake-up.
  const linked = run.filter(
    (m) =>
      m.from === 'B' &&
      m.to === 'A' &&
      m.expects_reply === false &&
      m.reply_to === question.mid,
  );
  if (linked.length !== 1) {
    return { answer: null, question };
  }
  return { answer: linked[0] as RoomMessage, question };
}

export interface WaitForAnswerOptions {
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly isCancelled?: () => boolean;
  readonly onPoll?: () => void;
}

/**
 * Wait until the linked answer R appears, or the timeout elapses. The first
 * check is synchronous, so an answer published before subscription is detected
 * immediately (race 1); the poll loop catches an answer that appears later
 * (race 2).
 */
export async function waitForAnswer(
  roomDir: string,
  runId: string,
  opts: WaitForAnswerOptions,
): Promise<RoomMessage | null> {
  const pollMs = opts.pollMs ?? 50;
  const now = opts.now ?? ((): Date => new Date());
  const sleep = opts.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  const start = now().getTime();
  for (;;) {
    const { answer } = findAnswer(roomDir, runId);
    if (answer !== null) {
      return answer;
    }
    opts.onPoll?.();
    if (opts.isCancelled?.() === true) {
      return null;
    }
    const elapsed = now().getTime() - start;
    if (elapsed >= opts.timeoutMs) {
      return null;
    }
    await sleep(Math.min(pollMs, opts.timeoutMs - elapsed));
  }
}

/** One activation reservation record (sanitized: ids and pid only). */
export interface ActivationRecord {
  readonly run_id: string;
  readonly profile: string;
  readonly answer_mid: string;
  readonly pid: number;
  readonly claimed_at: string;
}

/** Deterministic activation file name for (run, profile, answer mid). */
export function activationFileName(runId: string, profile: string, answerMid: string): string {
  return `${runId}.${profile}.${answerMid}${ACTIVATION_SUFFIX}`;
}

export function activationPath(
  activationDir: string,
  runId: string,
  profile: string,
  answerMid: string,
): string {
  return path.join(activationDir, activationFileName(runId, profile, answerMid));
}

function readActivationFile(file: string): ActivationRecord | null {
  if (!existsSync(file)) {
    return null;
  }
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const rec = parsed as Record<string, unknown>;
  if (
    typeof rec['run_id'] !== 'string' ||
    typeof rec['profile'] !== 'string' ||
    typeof rec['answer_mid'] !== 'string'
  ) {
    return null;
  }
  return {
    run_id: rec['run_id'],
    profile: rec['profile'],
    answer_mid: rec['answer_mid'],
    pid: typeof rec['pid'] === 'number' ? rec['pid'] : 0,
    claimed_at: typeof rec['claimed_at'] === 'string' ? rec['claimed_at'] : '',
  };
}

export interface ReserveOutcome {
  /** True when THIS call created the reservation. */
  readonly ok: boolean;
  /** The existing reservation when another caller won. */
  readonly existing: ActivationRecord | null;
}

/**
 * Atomically reserve the single activation for (run_id, profile, answer_mid).
 * The file is created with an exclusive open (`wx`): the first caller wins,
 * every other caller gets EEXIST. This makes "exactly one A2 per signal" hold
 * across concurrent observers.
 */
export function reserveActivation(
  activationDir: string,
  runId: string,
  profile: string,
  answerMid: string,
  pid: number,
  now: () => Date = () => new Date(),
): ReserveOutcome {
  mkdirSync(activationDir, { recursive: true });
  const file = activationPath(activationDir, runId, profile, answerMid);
  const record: ActivationRecord = {
    run_id: runId,
    profile,
    answer_mid: answerMid,
    pid,
    claimed_at: now().toISOString(),
  };
  let fd: number;
  try {
    fd = openSync(file, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { ok: false, existing: readActivationFile(file) };
    }
    throw error;
  }
  try {
    writeFileSync(fd, JSON.stringify(record) + '\n', 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { ok: true, existing: null };
}

/** Read every activation record belonging to a run (oldest first). */
export function listActivations(activationDir: string, runId: string): ActivationRecord[] {
  if (!existsSync(activationDir)) {
    return [];
  }
  let names: string[];
  try {
    names = readdirSync(activationDir);
  } catch {
    return [];
  }
  const out: ActivationRecord[] = [];
  const prefix = `${runId}.`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(ACTIVATION_SUFFIX)) {
      continue;
    }
    const rec = readActivationFile(path.join(activationDir, name));
    if (rec !== null) {
      out.push(rec);
    }
  }
  out.sort((a, b) => (a.claimed_at < b.claimed_at ? -1 : a.claimed_at > b.claimed_at ? 1 : 0));
  return out;
}

/** Count activation reservations for a run. */
export function countActivations(activationDir: string, runId: string): number {
  return listActivations(activationDir, runId).length;
}

/** Fresh 128-bit label as 32 hex chars (used for the three run labels). */
export function freshLabel(): string {
  return randomBytes(16).toString('hex');
}
