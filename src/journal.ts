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

/** Event journal file name for the ARCH-003.2 dialogue stand. */
export const EVENT_FILE = 'dialogue.jsonl';

/**
 * Append one already-obfuscated technical event as a JSON line.
 *
 * Callers must pass only non-sensitive fields (identifiers, hashes, durations,
 * results) — never raw message text, prompts, secrets or full RPC packets
 * (agents.md §4.5, docs/WORKFLOW.md §5).
 */
export function appendEvent(dir: string, event: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, EVENT_FILE), JSON.stringify(event) + '\n', 'utf8');
}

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
  | 'profile_mismatch'
  | 'stale_record'
  | 'no_matching_record';

export interface VerifyResult {
  readonly ok: boolean;
  readonly reason: VerifyReason;
}

export interface VerifyOptions {
  /** Require the matched record to carry this profile (e.g. 'B' for S6). */
  readonly profile?: string;
  /** Require the matched record ts to be >= this ISO-8601 UTC timestamp. */
  readonly since?: string;
}

/**
 * Correlate a client-reported (session_id, nonce) pair with a successful
 * `tools/call brief` record in the journal. Diagnostics only; it is not a
 * defence against an agent with full machine access.
 *
 * - tampered nonce (session matches, hash differs) => `nonce_mismatch`;
 * - foreign session_id (no matching record) => `no_matching_record`;
 * - session+nonce match but wrong profile => `profile_mismatch`;
 * - session+nonce match but ts < since => `stale_record`.
 */
export function verifyCall(
  dir: string,
  sessionId: string,
  nonce: string,
  options: VerifyOptions = {},
): VerifyResult {
  const file = path.join(dir, JOURNAL_FILE);
  if (!existsSync(file)) {
    return { ok: false, reason: 'journal_not_found' };
  }
  const wantHash = sha256Hex(nonce);
  const lines = readFileSync(file, 'utf8').split('\n');
  let sawSession = false;
  let sawSessionNonce = false;
  let sawProfileMismatch = false;
  let sawStale = false;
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
    if (record.session_id !== sessionId) {
      continue;
    }
    sawSession = true;
    if (record.nonce_sha256 !== wantHash) {
      continue;
    }
    sawSessionNonce = true;
    if (options.profile !== undefined && record.profile !== options.profile) {
      sawProfileMismatch = true;
      continue;
    }
    if (options.since !== undefined && typeof record.ts === 'string') {
      // Compare numeric time, not ISO strings: second- and millisecond-precision
      // timestamps in the same second must not be treated as out of order.
      const recordMs = Date.parse(record.ts);
      const sinceMs = Date.parse(options.since);
      if (Number.isFinite(recordMs) && Number.isFinite(sinceMs) && recordMs < sinceMs) {
        sawStale = true;
        continue;
      }
    }
    return { ok: true, reason: 'match' };
  }
  if (sawSessionNonce && sawProfileMismatch) {
    return { ok: false, reason: 'profile_mismatch' };
  }
  if (sawSessionNonce && sawStale) {
    return { ok: false, reason: 'stale_record' };
  }
  if (sawSession) {
    return { ok: false, reason: 'nonce_mismatch' };
  }
  return { ok: false, reason: 'no_matching_record' };
}
