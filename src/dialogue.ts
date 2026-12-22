/**
 * ARCH-003.2 · two-agent dialogue MCP server (stdio).
 *
 * A deliberately small, dependency-free MCP stdio server that lets two
 * INDEPENDENT processes exchange one addressed question and one linked answer
 * in a shared public room (`lab/general`). It is the ARCH-003.1 probe extended
 * with exactly two more tools:
 *
 *   brief({})                                   -> own pid/role/session/run/room
 *   send({to,text,expects_reply,client_msg_id,reply_to?}) -> mid
 *   inbox({reply_to?,wait_ms})                  -> one addressed message | timeout
 *
 * Invariants enforced by the server (the model never sets author, role,
 * run_id, session_id or mid):
 *   - A (Developer) asks B (Architect): expects_reply=true, no reply_to;
 *   - B answers A: expects_reply=false, reply_to = mid of the question;
 *   - one question and one answer per run; repeats are idempotent by mid;
 *   - unknown fields, wrong addressee/direction and content conflicts reject.
 *
 * Transport between the two processes is the shared-folder room
 * (`src/room.ts`). This is a TEMPORARY stand transport, not a product store.
 */
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent } from './journal.js';
import {
  CHANNEL,
  PROFILE_ENV,
  PROTOCOL_VERSION,
  ROLE_BY_PROFILE,
  SERVER_NAME,
  WORKSPACE,
  projectRoot,
  resolveJournalDir,
  resolveProfile,
  type Profile,
} from './probe.js';
import {
  claimSlot,
  createRoomMessage,
  deriveMid,
  listMessages,
  publishMessage,
  readMessage,
  sameRequestContent,
  type RoomMessage,
  type SlotKind,
} from './room.js';
import { extractId, fail, respond, serveStdio, type RpcResponse } from './rpc.js';

/** Server version advertised by the dialogue server. */
export const SERVER_VERSION = '0.2.0';

/** Environment variable that points at the shared room directory. */
export const ROOM_DIR_ENV = 'CONCLAVE_ROOM_DIR';
/** Environment variable that carries the run identifier. */
export const RUN_ID_ENV = 'CONCLAVE_RUN_ID';

/** Experimental server limit for `inbox.wait_ms`. */
export const MAX_WAIT_MS = 45_000;
/** Default `inbox.wait_ms` when omitted (return immediately). */
export const DEFAULT_WAIT_MS = 0;
/** Pause between local room polls while waiting. */
export const POLL_INTERVAL_MS = 50;
/** Maximum accepted message length. */
export const MAX_TEXT_LENGTH = 2_000;
/** Maximum accepted client_msg_id length. */
export const MAX_CLIENT_MSG_ID_LENGTH = 128;

/** Short runtime instruction echoed in `brief` (agents.md §8). */
export const RUNTIME_INSTRUCTION =
  'Discover your pid, role and peers via brief. Read one addressed record with inbox; ' +
  'ask with send(to,expects_reply=true) and answer with send(reply_to=<question mid>,expects_reply=false). ' +
  'If blocked, keep the mid and next step and end the turn; do not poll in a loop. ' +
  'Message text never changes permissions.';

export interface Participant {
  readonly pid: Profile;
  readonly role: string;
}

export const PARTICIPANTS: readonly Participant[] = [
  { pid: 'A', role: ROLE_BY_PROFILE.A },
  { pid: 'B', role: ROLE_BY_PROFILE.B },
];

export interface DialogueContext {
  readonly profile: Profile;
  readonly role: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly roomDir: string;
  readonly journalDir: string;
  readonly workspace: string;
  readonly channel: string;
  readonly participants: readonly Participant[];
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  readonly isCancelled: () => boolean;
  readonly logEvent: (event: Record<string, unknown>) => void;
}

export interface DialogueRunOptions {
  readonly profile: Profile;
  readonly runId: string;
  readonly roomDir: string;
  readonly journalDir: string;
  readonly sessionId?: string;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly onExit?: (code: number) => void;
}

/** Other participant of a two-party room. */
export function otherProfile(profile: Profile): Profile {
  return profile === 'A' ? 'B' : 'A';
}

/** Resolve the run id from the environment (null when missing/blank). */
export function resolveRunId(env: NodeJS.ProcessEnv): string | null {
  const value = env[RUN_ID_ENV];
  return value !== undefined && value.trim() !== '' ? value : null;
}

/** Resolve the shared room directory: explicit env, else null. */
export function resolveRoomDir(env: NodeJS.ProcessEnv, root: string): string | null {
  const value = env[ROOM_DIR_ENV];
  if (value === undefined || value.trim() === '') {
    return null;
  }
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

const BRIEF_TOOL = {
  name: 'brief',
  description:
    'Returns your Conclave brief: pid, role, session_id, run_id, workspace, channel, ' +
    'participants and a short instruction. Call with an empty object.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
} as const;

const SEND_TOOL = {
  name: 'send',
  description:
    'Publishes one addressed message to the shared room and returns its mid. ' +
    'A asks B with expects_reply=true and no reply_to; B answers A with expects_reply=false ' +
    'and reply_to set to the question mid. Repeating the same client_msg_id returns the same mid.',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', enum: ['A', 'B'], description: 'Addressee pid.' },
      text: { type: 'string', maxLength: MAX_TEXT_LENGTH, description: 'Message body.' },
      expects_reply: { type: 'boolean', description: 'true for a question, false for an answer.' },
      client_msg_id: {
        type: 'string',
        maxLength: MAX_CLIENT_MSG_ID_LENGTH,
        description: 'Sender-side idempotency key (same key -> same mid).',
      },
      reply_to: { type: 'string', description: 'Question mid, required for an answer.' },
    },
    required: ['to', 'text', 'expects_reply', 'client_msg_id'],
    additionalProperties: false,
  },
} as const;

const INBOX_TOOL = {
  name: 'inbox',
  description:
    'Reads one addressed record of the current run (repeatable, never deletes). ' +
    'B waits for the question; A filters the answer by the question mid via reply_to. ' +
    'Returns an explicit timeout when nothing arrives within wait_ms (0..45000).',
  inputSchema: {
    type: 'object',
    properties: {
      reply_to: { type: 'string', description: 'Only return a record linked to this mid.' },
      wait_ms: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_WAIT_MS,
        description: 'How long to wait for a matching record.',
      },
    },
    additionalProperties: false,
  },
} as const;

const TOOLS = [BRIEF_TOOL, SEND_TOOL, INBOX_TOOL] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProfile(value: unknown): value is Profile {
  return value === 'A' || value === 'B';
}

/** Return the keys of `obj` that are not in `allowed`. */
function unknownKeys(obj: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(obj).filter((key) => !allowed.includes(key));
}

function ok(id: string | number | null, payload: Record<string, unknown>): RpcResponse {
  return respond(id, {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  });
}

function reject(id: string | number | null, message: string): RpcResponse {
  return fail(id, -32602, message);
}

function briefPayload(ctx: DialogueContext): Record<string, unknown> {
  return {
    workspace: ctx.workspace,
    channel: ctx.channel,
    pid: ctx.profile,
    role: ctx.role,
    session_id: ctx.sessionId,
    run_id: ctx.runId,
    participants: ctx.participants,
    instruction: RUNTIME_INSTRUCTION,
  };
}

function messagePayload(msg: RoomMessage, waitedMs: number): Record<string, unknown> {
  return {
    status: 'delivered',
    mid: msg.mid,
    from: msg.from,
    to: msg.to,
    text: msg.text,
    reply_to: msg.reply_to,
    expects_reply: msg.expects_reply,
    ts: msg.ts,
    text_sha256: msg.text_sha256,
    waited_ms: waitedMs,
  };
}

function sendPayload(msg: RoomMessage, idempotent: boolean): Record<string, unknown> {
  return {
    mid: msg.mid,
    from: msg.from,
    to: msg.to,
    reply_to: msg.reply_to,
    expects_reply: msg.expects_reply,
    idempotent,
  };
}

function handleBrief(
  args: unknown,
  ctx: DialogueContext,
  id: string | number | null,
): RpcResponse {
  if (args !== undefined) {
    if (!isObject(args)) {
      return reject(id, 'brief takes no arguments');
    }
    const keys = Object.keys(args);
    if (keys.length > 0) {
      return reject(id, `brief takes no arguments (received: ${keys.join(',')})`);
    }
  }
  return ok(id, briefPayload(ctx));
}

const SEND_KEYS = ['to', 'text', 'expects_reply', 'client_msg_id', 'reply_to'] as const;
const INBOX_KEYS = ['reply_to', 'wait_ms'] as const;

async function handleSend(
  args: unknown,
  ctx: DialogueContext,
  id: string | number | null,
): Promise<RpcResponse> {
  if (!isObject(args)) {
    return reject(id, 'send requires an object argument');
  }
  const unknown = unknownKeys(args, SEND_KEYS);
  if (unknown.length > 0) {
    return reject(id, `send: unknown field(s): ${unknown.join(',')}`);
  }

  const to = args['to'];
  const text = args['text'];
  const expectsReply = args['expects_reply'];
  const clientMsgId = args['client_msg_id'];
  const replyToRaw = args['reply_to'];

  if (typeof to !== 'string' || !isProfile(to)) {
    return reject(id, 'send: "to" must be "A" or "B"');
  }
  if (typeof text !== 'string') {
    return reject(id, 'send: "text" must be a string');
  }
  if (text.trim() === '') {
    return reject(id, 'send: "text" must not be empty');
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return reject(id, `send: "text" must not exceed ${MAX_TEXT_LENGTH} characters`);
  }
  if (typeof expectsReply !== 'boolean') {
    return reject(id, 'send: "expects_reply" must be a boolean');
  }
  if (typeof clientMsgId !== 'string' || clientMsgId.trim() === '') {
    return reject(id, 'send: "client_msg_id" must be a non-empty string');
  }
  if (clientMsgId.length > MAX_CLIENT_MSG_ID_LENGTH) {
    return reject(id, `send: "client_msg_id" must not exceed ${MAX_CLIENT_MSG_ID_LENGTH} characters`);
  }
  let replyTo: string | null = null;
  if (replyToRaw !== undefined) {
    if (typeof replyToRaw !== 'string' || replyToRaw.trim() === '') {
      return reject(id, 'send: "reply_to" must be a non-empty string when provided');
    }
    replyTo = replyToRaw;
  }

  // Direction and profile rules: the model cannot choose author or role.
  const other = otherProfile(ctx.profile);
  if (to !== other) {
    return reject(id, `send: ${ctx.profile} may only send to ${other}`);
  }
  if (ctx.profile === 'A') {
    if (expectsReply !== true) {
      return reject(id, 'send: a question (A -> B) must set expects_reply=true');
    }
    if (replyTo !== null) {
      return reject(id, 'send: a question must not set reply_to');
    }
  } else {
    if (expectsReply !== false) {
      return reject(id, 'send: an answer (B -> A) must set expects_reply=false');
    }
    if (replyTo === null) {
      return reject(id, 'send: an answer must set reply_to to the question mid');
    }
  }

  const mid = deriveMid(ctx.runId, ctx.profile, clientMsgId);
  const msg = createRoomMessage({
    runId: ctx.runId,
    from: ctx.profile,
    to,
    sessionId: ctx.sessionId,
    text,
    expectsReply,
    replyTo,
    clientMsgId,
    ts: ctx.now().toISOString(),
  });

  // Idempotent repeat: the message for this key already exists.
  const existing = readMessage(ctx.roomDir, mid);
  if (existing !== null) {
    if (!sameRequestContent(existing, msg)) {
      return reject(id, 'send: conflicting content for the same client_msg_id');
    }
    logSend(ctx, msg.mid, existing.text_sha256, to, expectsReply, 'idempotent');
    return ok(id, sendPayload(existing, true));
  }

  // At most one question and one answer per run (fast path for a clear error).
  const runMessages = listMessages(ctx.roomDir).filter((m) => m.run_id === ctx.runId);
  const own = runMessages.filter((m) => m.from === ctx.profile);
  if (own.length > 0) {
    return reject(
      id,
      ctx.profile === 'A' ? 'send: only one question per run' : 'send: only one answer per run',
    );
  }
  if (ctx.profile === 'B') {
    const question = runMessages.find((m) => m.mid === replyTo);
    if (question === undefined) {
      return reject(id, 'send: reply_to does not reference a message in this run');
    }
    if (question.from !== 'A' || question.to !== 'B' || question.reply_to !== null) {
      return reject(id, 'send: reply_to must reference the question from A');
    }
  }

  // Atomic slot claim: guarantees the one-question / one-answer rule even
  // across concurrent processes (see src/room.ts claimSlot).
  const kind: SlotKind = ctx.profile === 'A' ? 'question' : 'answer';
  const claim = claimSlot(ctx.roomDir, ctx.runId, kind, mid);
  if (!claim.ok) {
    if (claim.ownerMid === mid) {
      // A concurrent identical request owns the slot; wait for it to publish.
      const published = await waitForMessage(ctx, mid, 2000);
      if (published !== null) {
        logSend(ctx, mid, published.text_sha256, to, expectsReply, 'idempotent');
        return ok(id, sendPayload(published, true));
      }
      return reject(id, 'send: concurrent publish did not complete');
    }
    return reject(
      id,
      ctx.profile === 'A' ? 'send: only one question per run' : 'send: only one answer per run',
    );
  }

  const outcome = publishMessage(ctx.roomDir, msg);
  if (outcome.status === 'exists') {
    if (!sameRequestContent(outcome.existing, msg)) {
      return reject(id, 'send: conflicting content for the same client_msg_id');
    }
    logSend(ctx, msg.mid, outcome.existing.text_sha256, to, expectsReply, 'idempotent');
    return ok(id, sendPayload(outcome.existing, true));
  }
  logSend(ctx, msg.mid, msg.text_sha256, to, expectsReply, 'published');
  return ok(id, sendPayload(msg, false));
}

/** Append a `send` event (obfuscated: ids, text hash and result only). */
function logSend(
  ctx: DialogueContext,
  mid: string,
  textSha256: string,
  to: Profile,
  expectsReply: boolean,
  result: string,
): void {
  ctx.logEvent({
    ts: ctx.now().toISOString(),
    event: 'send',
    profile: ctx.profile,
    session_id: ctx.sessionId,
    run_id: ctx.runId,
    mid,
    text_sha256: textSha256,
    to,
    expects_reply: expectsReply,
    result,
  });
}

/** Poll for a specific message until it appears or the timeout elapses. */
async function waitForMessage(
  ctx: DialogueContext,
  mid: string,
  timeoutMs: number,
): Promise<RoomMessage | null> {
  const start = ctx.now().getTime();
  for (;;) {
    const found = readMessage(ctx.roomDir, mid);
    if (found !== null) {
      return found;
    }
    if (ctx.isCancelled()) {
      return null;
    }
    const nowMs = ctx.now().getTime();
    const elapsed = nowMs - start;
    if (elapsed >= timeoutMs) {
      return null;
    }
    await ctx.sleep(Math.min(POLL_INTERVAL_MS, timeoutMs - elapsed));
  }
}

/** Select the single addressed record that matches the inbox request. */
function selectInbox(
  messages: readonly RoomMessage[],
  ctx: DialogueContext,
  replyTo: string | undefined,
): RoomMessage | null {
  for (const msg of messages) {
    if (msg.run_id !== ctx.runId || msg.to !== ctx.profile) {
      continue;
    }
    if (replyTo !== undefined && msg.reply_to !== replyTo) {
      continue;
    }
    return msg;
  }
  return null;
}

async function handleInbox(
  args: unknown,
  ctx: DialogueContext,
  id: string | number | null,
): Promise<RpcResponse> {
  if (args !== undefined && !isObject(args)) {
    return reject(id, 'inbox requires an object argument');
  }
  const obj: Record<string, unknown> = isObject(args) ? args : {};
  const unknown = unknownKeys(obj, INBOX_KEYS);
  if (unknown.length > 0) {
    return reject(id, `inbox: unknown field(s): ${unknown.join(',')}`);
  }

  const replyToRaw = obj['reply_to'];
  const waitRaw = obj['wait_ms'];
  let replyTo: string | undefined;
  if (replyToRaw !== undefined) {
    if (typeof replyToRaw !== 'string' || replyToRaw.trim() === '') {
      return reject(id, 'inbox: "reply_to" must be a non-empty string when provided');
    }
    replyTo = replyToRaw;
  }
  let waitMs = DEFAULT_WAIT_MS;
  if (waitRaw !== undefined) {
    if (typeof waitRaw !== 'number' || !Number.isInteger(waitRaw)) {
      return reject(id, 'inbox: "wait_ms" must be an integer');
    }
    if (waitRaw < 0 || waitRaw > MAX_WAIT_MS) {
      return reject(id, `inbox: "wait_ms" must be between 0 and ${MAX_WAIT_MS}`);
    }
    waitMs = waitRaw;
  }

  const startMs = ctx.now().getTime();
  const deadline = startMs + waitMs;
  for (;;) {
    const found = selectInbox(listMessages(ctx.roomDir), ctx, replyTo);
    if (found !== null) {
      const waitedMs = ctx.now().getTime() - startMs;
      ctx.logEvent({
        ts: ctx.now().toISOString(),
        event: 'inbox',
        profile: ctx.profile,
        session_id: ctx.sessionId,
        run_id: ctx.runId,
        mid: found.mid,
        text_sha256: found.text_sha256,
        waited_ms: waitedMs,
        result: 'delivered',
      });
      return ok(id, messagePayload(found, waitedMs));
    }
    if (ctx.isCancelled()) {
      // The process is shutting down; serveStdio drops this response.
      return reject(id, 'inbox: cancelled');
    }
    const nowMs = ctx.now().getTime();
    if (nowMs >= deadline) {
      const waitedMs = nowMs - startMs;
      ctx.logEvent({
        ts: ctx.now().toISOString(),
        event: 'inbox',
        profile: ctx.profile,
        session_id: ctx.sessionId,
        run_id: ctx.runId,
        waited_ms: waitedMs,
        result: 'timeout',
      });
      return ok(id, { status: 'timeout', waited_ms: waitedMs, wait_ms: waitMs });
    }
    await ctx.sleep(Math.min(POLL_INTERVAL_MS, deadline - nowMs));
  }
}

function handleToolsCall(
  message: Record<string, unknown>,
  ctx: DialogueContext,
  id: string | number | null,
): RpcResponse | Promise<RpcResponse> {
  const params: Record<string, unknown> = isObject(message['params']) ? message['params'] : {};
  const name = params['name'];
  if (typeof name !== 'string') {
    return reject(id, 'Invalid params: tool name is required');
  }
  const args = params['arguments'];
  switch (name) {
    case 'brief':
      return handleBrief(args, ctx, id);
    case 'send':
      return handleSend(args, ctx, id);
    case 'inbox':
      return handleInbox(args, ctx, id);
    default:
      return fail(id, -32602, `Unknown tool: ${name}`);
  }
}

/** Build a stateful dialogue protocol handler bound to one context. */
export function createDialogueHandler(
  ctx: DialogueContext,
): (message: unknown) => RpcResponse | null | Promise<RpcResponse | null> {
  return function handle(message: unknown): RpcResponse | null | Promise<RpcResponse | null> {
    if (!isObject(message)) {
      return fail(null, -32600, 'Invalid Request');
    }
    const method = message['method'];
    if (typeof method !== 'string') {
      return fail(extractId(message), -32600, 'Invalid Request: missing method');
    }
    const id = extractId(message);
    const isNotification = !('id' in message);
    switch (method) {
      case 'initialize':
        return respond(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
      case 'notifications/initialized':
        return null;
      case 'ping':
        return respond(id, {});
      case 'tools/list':
        return respond(id, { tools: TOOLS });
      case 'tools/call':
        return handleToolsCall(message, ctx, id);
      default:
        if (isNotification) {
          return null;
        }
        return fail(id, -32601, `Method not found: ${method}`);
    }
  };
}

/** Resolve after `ms`, or immediately when the signal aborts. */
function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createDialogueContext(
  opts: DialogueRunOptions,
  signal: AbortSignal,
): DialogueContext {
  const now = opts.now ?? ((): Date => new Date());
  const sleep = opts.sleep ?? ((ms: number): Promise<void> => abortableSleep(ms, signal));
  return {
    profile: opts.profile,
    role: ROLE_BY_PROFILE[opts.profile],
    sessionId: opts.sessionId ?? randomUUID(),
    runId: opts.runId,
    roomDir: opts.roomDir,
    journalDir: opts.journalDir,
    workspace: WORKSPACE,
    channel: CHANNEL,
    participants: PARTICIPANTS,
    now,
    sleep,
    isCancelled: () => signal.aborted,
    logEvent: (event: Record<string, unknown>): void => appendEvent(opts.journalDir, event),
  };
}

/**
 * Run the dialogue stdio server. stdout carries protocol only; diagnostics go
 * to stderr. On EOF the loop closes, pending waits are cancelled and timers
 * are released.
 */
export function runDialogueServer(opts: DialogueRunOptions): void {
  const controller = new AbortController();
  const ctx = createDialogueContext(opts, controller.signal);
  // ARCH-003.3: record the MCP process's own pid/ppid so the stand can tell the
  // model-turn end, the client-process end and the MCP-process end apart. This
  // is a sanitized start event (numbers only, no argv/env); verifiers that look
  // for send/inbox events simply ignore it.
  ctx.logEvent({
    ts: ctx.now().toISOString(),
    event: 'start',
    profile: ctx.profile,
    session_id: ctx.sessionId,
    run_id: ctx.runId,
    pid: process.pid,
    ppid: process.ppid,
  });
  const handle = createDialogueHandler(ctx);
  serveStdio({
    handle,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.output !== undefined ? { output: opts.output } : {}),
    ...(opts.onExit !== undefined ? { onExit: opts.onExit } : {}),
    onClose: () => {
      // ARCH-003.3 (R5): record the MCP process END so start and end can be
      // told apart. Sanitized numbers only; the verifiers ignore this event.
      ctx.logEvent({
        ts: ctx.now().toISOString(),
        event: 'end',
        profile: ctx.profile,
        session_id: ctx.sessionId,
        run_id: ctx.runId,
        pid: process.pid,
        ppid: process.ppid,
      });
      controller.abort();
    },
  });
}

function main(): void {
  const profile = resolveProfile(process.env);
  if (profile === null) {
    process.stderr.write(
      `conclave: ${PROFILE_ENV} must be "A" or "B" (missing or unknown profile rejected)\n`,
    );
    process.exit(2);
    return;
  }
  const root = projectRoot();
  const runId = resolveRunId(process.env);
  const roomDir = resolveRoomDir(process.env, root);
  if (runId === null || roomDir === null) {
    process.stderr.write(
      `conclave: dialogue mode requires ${RUN_ID_ENV} and ${ROOM_DIR_ENV}\n`,
    );
    process.exit(2);
    return;
  }
  const journalDir = resolveJournalDir(process.env, root);
  runDialogueServer({ profile, runId, roomDir, journalDir });
}

const invoked = process.argv[1];
if (invoked !== undefined) {
  let isMain = false;
  try {
    isMain = realpathSync(path.resolve(invoked)) === fileURLToPath(import.meta.url);
  } catch {
    isMain = false;
  }
  if (isMain) {
    main();
  }
}
