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
 * On a filesystem without hard links (some FAT volumes) publish falls back to
 * an exclusive create (`open` with `wx`), which still refuses overwrites but
 * has a weaker (non-atomic) visibility guarantee. macOS/APFS and Windows NTFS
 * support hard links.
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

/**
 * Publish a message atomically and without overwrite.
 *
 * - `published`  — this call created the file;
 * - `exists`     — the name already existed (idempotent repeat or duplicate);
 *                  the caller decides between idempotency and a content conflict.
 *
 * Any other filesystem error is rethrown.
 */
export function publishMessage(roomDir: string, msg: RoomMessage): PublishOutcome {
  mkdirSync(roomDir, { recursive: true });
  const finalPath = path.join(roomDir, messageFileName(msg.mid));
  const data = serializeMessage(msg);
  const tmpPath = path.join(
    roomDir,
    `${ROOM_TEMP_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`,
  );

  const fd = openSync(tmpPath, 'wx');
  try {
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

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
      return publishWithoutHardLink(finalPath, data);
    }
    throw error;
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

/**
 * Fallback for filesystems without hard links: exclusive create refuses
 * overwrites but cannot guarantee atomic visibility of the full content.
 */
function publishWithoutHardLink(finalPath: string, data: string): PublishOutcome {
  let fd: number;
  try {
    fd = openSync(finalPath, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = readMessageFile(finalPath);
      if (existing !== null) {
        return { status: 'exists', existing };
      }
    }
    throw error;
  }
  try {
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { status: 'published' };
}
