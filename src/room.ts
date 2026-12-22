/**
 * ARCH-003.2 · shared-folder room transport.
 *
 * The two dialogue participants are independent stdio MCP processes with
 * separate memory, so the stand exchanges its two synthetic messages (one
 * question, one answer) through a shared directory instead of an in-process
 * queue. This is a TEMPORARY stand transport WITHOUT product-DB guarantees.
 *
 * Chosen approach (justified in Reports/ARCH-003.2-RESULT.md):
 * - ONE immutable JSON file per message, named by its deterministic `mid`;
 * - atomic publish: the full content is written to a temp file and then
 *   hard-linked to the final name. `link` fails with EEXIST when the name
 *   already exists, which gives "no overwrite" and "no competing duplicates"
 *   at the same time;
 * - readers only ever observe fully written files: the final name appears
 *   only through the atomic link, never partially.
 *
 * On a filesystem without hard links publish falls back to a temp-file +
 * atomic `rename`, so a partially written file is never visible either.
 *
 * A separate per-(run, kind) SLOT file (`.claims/<run>-<question|answer>`) is
 * created with an exclusive open. It makes "at most one question and one
 * answer per run" atomic across processes (see `claimSlot`).
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './journal.js';
import type { Profile } from './probe.js';

/** File suffix for published room messages. */
export const ROOM_FILE_SUFFIX = '.json';
/** Prefix for in-flight temp files (never listed as messages). */
export const ROOM_TEMP_PREFIX = '.tmp-';
/** Directory holding per-run slot claims (ignored by listMessages). */
export const ROOM_CLAIMS_DIR = '.claims';

/** The two message kinds of the diagnostic dialogue. */
export type SlotKind = 'question' | 'answer';

/** One message as stored in the room (synthetic, stand-only). */
export interface RoomMessage {
  readonly mid: string;
  readonly run_id: string;
  readonly from: Profile;
  readonly to: Profile;
  /** Session of the publishing process; stamped by the server, never the model. */
  readonly session_id: string;
  readonly text: string;
  readonly text_sha256: string;
  readonly expects_reply: boolean;
  readonly reply_to: string | null;
  readonly client_msg_id: string;
  readonly ts: string;
}

/** Inputs used to build a message; the server fills `mid`, `text_sha256`, `ts`. */
export interface RoomMessageInput {
  readonly runId: string;
  readonly from: Profile;
  readonly to: Profile;
  readonly sessionId: string;
  readonly text: string;
  readonly expectsReply: boolean;
  readonly replyTo: string | null;
  readonly clientMsgId: string;
  readonly ts: string;
}

export type PublishOutcome =
  | { readonly status: 'published' }
  | { readonly status: 'exists'; readonly existing: RoomMessage };

export interface PublishOptions {
  /** Force the no-hard-link path (tests / filesystems without hard links). */
  readonly forceNoHardLink?: boolean;
}

/** Deterministic message id: repeat of the same request yields the same mid. */
export function deriveMid(runId: string, from: Profile, clientMsgId: string): string {
  return 'm' + sha256Hex(`${runId}\n${from}\n${clientMsgId}`).slice(0, 24);
}

export function messageFileName(mid: string): string {
  return `${mid}${ROOM_FILE_SUFFIX}`;
}

/** Canonical (key-sorted) serialization, so equal messages serialize equal. */
export function serializeMessage(msg: RoomMessage): string {
  const ordered: Record<string, unknown> = {
    client_msg_id: msg.client_msg_id,
    expects_reply: msg.expects_reply,
    from: msg.from,
    mid: msg.mid,
    reply_to: msg.reply_to,
    run_id: msg.run_id,
    session_id: msg.session_id,
    text: msg.text,
    text_sha256: msg.text_sha256,
    to: msg.to,
    ts: msg.ts,
  };
  return JSON.stringify(ordered);
}

function isProfile(value: unknown): value is Profile {
  return value === 'A' || value === 'B';
}

/**
 * Parse and validate a stored message. Returns null for anything that is not a
 * complete, self-consistent record (missing field, wrong type, or a text hash
 * that does not match its text). A null here means the record is not usable —
 * a corrupt or partially written file is never accepted.
 */
export function parseMessage(raw: string): RoomMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const {
    mid,
    run_id,
    from,
    to,
    session_id,
    text,
    text_sha256,
    expects_reply,
    reply_to,
    client_msg_id,
    ts,
  } = record;
  if (
    typeof mid !== 'string' ||
    typeof run_id !== 'string' ||
    !isProfile(from) ||
    !isProfile(to) ||
    typeof session_id !== 'string' ||
    typeof text !== 'string' ||
    typeof text_sha256 !== 'string' ||
    typeof expects_reply !== 'boolean' ||
    !(reply_to === null || typeof reply_to === 'string') ||
    typeof client_msg_id !== 'string' ||
    typeof ts !== 'string'
  ) {
    return null;
  }
  if (sha256Hex(text) !== text_sha256) {
    return null;
  }
  return {
    mid,
    run_id,
    from,
    to,
    session_id,
    text,
    text_sha256,
    expects_reply,
    reply_to,
    client_msg_id,
    ts,
  };
}

/** Build a message from inputs, computing `mid` and `text_sha256`. */
export function createRoomMessage(input: RoomMessageInput): RoomMessage {
  return {
    mid: deriveMid(input.runId, input.from, input.clientMsgId),
    run_id: input.runId,
    from: input.from,
    to: input.to,
    session_id: input.sessionId,
    text: input.text,
    text_sha256: sha256Hex(input.text),
    expects_reply: input.expectsReply,
    reply_to: input.replyTo,
    client_msg_id: input.clientMsgId,
    ts: input.ts,
  };
}

/** True when two messages carry the same request content (ts excluded). */
export function sameRequestContent(a: RoomMessage, b: RoomMessage): boolean {
  return (
    a.to === b.to &&
    a.text === b.text &&
    a.expects_reply === b.expects_reply &&
    a.reply_to === b.reply_to
  );
}

function readMessageFile(filePath: string): RoomMessage | null {
  if (!existsSync(filePath)) {
    return null;
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  return parseMessage(raw);
}

function compareMessages(a: RoomMessage, b: RoomMessage): number {
  const ta = Date.parse(a.ts);
  const tb = Date.parse(b.ts);
  const na = Number.isFinite(ta) ? ta : 0;
  const nb = Number.isFinite(tb) ? tb : 0;
  if (na !== nb) {
    return na - nb;
  }
  return a.mid < b.mid ? -1 : a.mid > b.mid ? 1 : 0;
}

/** Read one message by mid, or null when absent/invalid. */
export function readMessage(roomDir: string, mid: string): RoomMessage | null {
  return readMessageFile(path.join(roomDir, messageFileName(mid)));
}

/** List all valid messages in the room, oldest first (deterministic). */
export function listMessages(roomDir: string): RoomMessage[] {
  if (!existsSync(roomDir)) {
    return [];
  }
  let names: string[];
  try {
    names = readdirSync(roomDir);
  } catch {
    return [];
  }
  const out: RoomMessage[] = [];
  for (const name of names) {
    if (name.startsWith('.') || !name.endsWith(ROOM_FILE_SUFFIX)) {
      continue;
    }
    const msg = readMessageFile(path.join(roomDir, name));
    if (msg !== null) {
      out.push(msg);
    }
  }
  out.sort(compareMessages);
  return out;
}

/** Outcome of removing a raw secret from a room directory (R4.2/R4.3). */
export interface RoomScrubResult {
  /** The raw secret was found somewhere in the room directory. */
  readonly leaked: boolean;
  /**
   * The secret could NOT be fully removed (cleanup incomplete). A failed
   * cleanup is never reported as success.
   */
  readonly residual: boolean;
}

/**
 * R4.2/R4.3 · Remove every room FILE whose raw content contains `secret`, so a
 * leaked control label is not stored any further. Detection scans the whole room
 * directory (not only published message files); removal targets the files that
 * contain it. The result distinguishes "not present" from "removed" from
 * "present but NOT removable". The secret itself is never returned or logged.
 */
export function scrubRoomSecret(roomDir: string, secret: string): RoomScrubResult {
  if (secret === '' || !existsSync(roomDir)) {
    return { leaked: false, residual: false };
  }
  let names: string[];
  try {
    names = readdirSync(roomDir);
  } catch {
    return { leaked: false, residual: false };
  }
  const hit: string[] = [];
  for (const name of names) {
    const file = path.join(roomDir, name);
    try {
      if (readFileSync(file, 'utf8').includes(secret)) {
        hit.push(file);
      }
    } catch {
      // A directory or unreadable entry: not a stored message we can scan.
    }
  }
  if (hit.length === 0) {
    return { leaked: false, residual: false };
  }
  for (const file of hit) {
    try {
      rmSync(file, { force: true });
    } catch {
      // Best effort; the re-scan below records any residue.
    }
  }
  const residual = hit.some((file) => {
    try {
      return existsSync(file) && readFileSync(file, 'utf8').includes(secret);
    } catch {
      return true;
    }
  });
  return { leaked: true, residual };
}

export interface SlotClaim {
  /** True when this call created the slot. */
  readonly ok: boolean;
  /** Mid stored in an existing slot (null if unreadable/empty). */
  readonly ownerMid: string | null;
}

export function slotFilePath(roomDir: string, runId: string, kind: SlotKind): string {
  return path.join(roomDir, ROOM_CLAIMS_DIR, `${runId}-${kind}`);
}

function readSlotMid(file: string): string | null {
  try {
    const raw = readFileSync(file, 'utf8').trim();
    return raw === '' ? null : raw;
  } catch {
    return null;
  }
}

/**
 * Atomically claim the one question / one answer slot for a run.
 *
 * The slot file is created with an exclusive open (`wx`): the first process
 * wins, every other process gets EEXIST. This makes "at most one question and
 * one answer per run" hold even across concurrent processes, without a DB.
 */
export function claimSlot(roomDir: string, runId: string, kind: SlotKind, mid: string): SlotClaim {
  const file = slotFilePath(roomDir, runId, kind);
  mkdirSync(path.dirname(file), { recursive: true });
  let fd: number;
  try {
    fd = openSync(file, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return { ok: false, ownerMid: readSlotMid(file) };
    }
    throw error;
  }
  try {
    writeFileSync(fd, mid, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { ok: true, ownerMid: mid };
}

function writeTempFile(tmpPath: string, data: string): void {
  const fd = openSync(tmpPath, 'wx');
  try {
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function tempPath(roomDir: string): string {
  return path.join(roomDir, `${ROOM_TEMP_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`);
}

/**
 * Publish a message atomically and without overwrite.
 *
 * - `published`  — this call created the file;
 * - `exists`     — the name already existed (idempotent repeat or duplicate);
 *                  the caller decides between idempotency and a content conflict.
 *
 * Any other filesystem error is rethrown.
 */
export function publishMessage(
  roomDir: string,
  msg: RoomMessage,
  opts: PublishOptions = {},
): PublishOutcome {
  mkdirSync(roomDir, { recursive: true });
  const finalPath = path.join(roomDir, messageFileName(msg.mid));
  const data = serializeMessage(msg);

  if (opts.forceNoHardLink === true) {
    return publishViaRename(roomDir, finalPath, data);
  }

  const tmpPath = tempPath(roomDir);
  writeTempFile(tmpPath, data);
  try {
    linkSync(tmpPath, finalPath);
    return { status: 'published' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      const existing = readMessageFile(finalPath);
      if (existing !== null) {
        return { status: 'exists', existing };
      }
      throw error;
    }
    if (code === 'EPERM' || code === 'EOPNOTSUPP' || code === 'ENOSYS' || code === 'ENOTSUP') {
      return publishViaRename(roomDir, finalPath, data);
    }
    throw error;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/**
 * Fallback for filesystems without hard links: write the full content to a
 * temp file, then `rename` it into place. Rename is atomic, so readers never
 * observe a partially written file. For a given mid the content is
 * deterministic, so a concurrent overwrite is content-identical.
 */
function publishViaRename(roomDir: string, finalPath: string, data: string): PublishOutcome {
  if (existsSync(finalPath)) {
    const existing = readMessageFile(finalPath);
    if (existing !== null) {
      return { status: 'exists', existing };
    }
  }
  const tmpPath = tempPath(roomDir);
  writeTempFile(tmpPath, data);
  try {
    renameSync(tmpPath, finalPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return { status: 'published' };
}
