/**
 * ARCH-003.1 probe journal.
 *
 * Local, Git-ignored JSONL journal used to correlate a `tools/call brief`
 * made by a real MCP client with the value the client reports back.
 *
 * Privacy rules (agents.md §4.5, docs/WORKFLOW.md §5):
 * - never store the raw nonce, secrets, prompts, full RPC packets or env;
 * - only a SHA-256 of the nonce plus obfuscated, non-sensitive fields.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Journal file name inside the run directory. */
export const JOURNAL_FILE = 'probe.jsonl';

/** SHA-256 (hex) of a UTF-8 string. */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** One line of the journal. Written only for successful `tools/call brief`. */
export interface JournalRecord {
  readonly ts: string;
  readonly session_id: string;
  readonly profile: string;
  readonly method: string;
  readonly tool: string;
  readonly result: string;
  readonly nonce_sha256: string;
}

/** Append one record as a JSON line, creating the directory when needed. */
export function appendJournal(dir: string, record: JournalRecord): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, JOURNAL_FILE), JSON.stringify(record) + '\n', 'utf8');
}

export type VerifyReason =
  | 'match'
  | 'journal_not_found'
  | 'session_mismatch'
  | 'nonce_mismatch'
  | 'no_matching_record';

export interface VerifyResult {
  readonly ok: boolean;
  readonly reason: VerifyReason;
}

/**
 * Correlate a client-reported (session_id, nonce) pair with a successful
 * `tools/call brief` record in the journal. Used for diagnostics only; it is
 * not a defence against an agent with full machine access.
 *
 * - a tampered nonce (session matches, hash differs) => `nonce_mismatch`;
 * - a foreign session_id (no record) => `session_mismatch`.
 */
export function verifyCall(dir: string, sessionId: string, nonce: string): VerifyResult {
  const file = path.join(dir, JOURNAL_FILE);
  if (!existsSync(file)) {
    return { ok: false, reason: 'journal_not_found' };
  }
  const wantHash = sha256Hex(nonce);
  const lines = readFileSync(file, 'utf8').split('\n');
  let sawSession = false;
  for (const line of lines) {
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
    if (typeof parsed !== 'object' || parsed === null) {
      continue;
    }
    const record = parsed as Partial<JournalRecord>;
    if (record.method !== 'tools/call' || record.tool !== 'brief' || record.result !== 'ok') {
      continue;
    }
    if (record.session_id === sessionId) {
      sawSession = true;
      if (record.nonce_sha256 === wantHash) {
        return { ok: true, reason: 'match' };
      }
    }
  }
  if (sawSession) {
    return { ok: false, reason: 'nonce_mismatch' };
  }
  return { ok: false, reason: 'no_matching_record' };
}
