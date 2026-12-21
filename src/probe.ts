/**
 * ARCH-003.1 · SourceCraft MCP probe (stdio).
 *
 * A minimal, dependency-free MCP stdio server exposing a single tool `brief`.
 * It speaks a deliberately small subset of MCP/JSON-RPC 2.0 over newline-
 * delimited stdio:
 *
 *   initialize, notifications/initialized, ping, tools/list, tools/call
 *
 * This is NOT full MCP compliance (see Reports/ARCH-003.1-RESULT.md). The
 * subset is what a probe needs to prove that an external client can reach the
 * tool and get a verifiable response.
 *
 * Transport is stdio on purpose for this spike: no long-running HTTP service.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJournal, sha256Hex, type JournalRecord } from './journal.js';

/** MCP protocol version advertised by the probe. */
export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_NAME = 'conclave-probe';
export const SERVER_VERSION = '0.1.0';

/** Fixed experiment labels (not proof of a secured identity). */
export const WORKSPACE = 'lab';
export const CHANNEL = 'general';

export type Profile = 'A' | 'B';

/** A -> Developer, B -> Architect. Experiment labels only. */
export const ROLE_BY_PROFILE: Record<Profile, string> = {
  A: 'Developer',
  B: 'Architect',
};

/** Environment variable that selects the profile at server start. */
export const PROFILE_ENV = 'CONCLAVE_PROFILE';
/** Environment variable that overrides the journal directory. */
export const JOURNAL_DIR_ENV = 'CONCLAVE_JOURNAL_DIR';
/** Environment variable that selects the default run directory (test|manual). */
export const RUN_MODE_ENV = 'CONCLAVE_RUN_MODE';

/** Payload returned by the `brief` tool. */
export interface BriefPayload {
  readonly workspace: string;
  readonly channel: string;
  readonly pid: string;
  readonly role: string;
  readonly session_id: string;
  readonly nonce: string;
}

export interface ServerContext {
  readonly profile: Profile;
  readonly sessionId: string;
  readonly journalDir: string;
  readonly now: () => Date;
  readonly generateNonce: () => string;
}

export interface JsonRpcErrorBody {
  readonly code: number;
  readonly message: string;
}

export type RpcResponse =
  | { readonly jsonrpc: '2.0'; readonly id: string | number | null; readonly result: unknown }
  | { readonly jsonrpc: '2.0'; readonly id: string | number | null; readonly error: JsonRpcErrorBody };

/** Parse CONCLAVE_PROFILE; return null when missing or unknown. */
export function resolveProfile(env: NodeJS.ProcessEnv): Profile | null {
  const value = env[PROFILE_ENV];
  return value === 'A' || value === 'B' ? value : null;
}

/** Project root derived from this module location (cwd-independent). */
export function projectRoot(): string {
  // dist/src/probe.js -> two levels up is the project root.
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** Resolve the journal directory: explicit override, else per-mode default. */
export function resolveJournalDir(env: NodeJS.ProcessEnv, root: string): string {
  const explicit = env[JOURNAL_DIR_ENV];
  if (explicit !== undefined && explicit.trim() !== '') {
    return path.isAbsolute(explicit) ? explicit : path.resolve(root, explicit);
  }
  const mode = env[RUN_MODE_ENV] === 'test' ? 'test' : 'manual';
  return path.join(root, '.conclave-local', mode);
}

/** Default nonce: 16 random bytes (>=128 bits) as hex. */
export function defaultNonce(): string {
  return randomBytes(16).toString('hex');
}

/** Build the brief payload for the given context. */
export function createBriefPayload(ctx: ServerContext): BriefPayload {
  return {
    workspace: WORKSPACE,
    channel: CHANNEL,
    pid: ctx.profile,
    role: ROLE_BY_PROFILE[ctx.profile],
    session_id: ctx.sessionId,
    nonce: ctx.generateNonce(),
  };
}

const BRIEF_TOOL = {
  name: 'brief',
  description:
    'Returns the Conclave probe brief (workspace, channel, pid, role, session_id, nonce). Call with an empty object.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
} as const;

function respond(id: string | number | null, result: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function fail(id: string | number | null, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function extractId(message: Record<string, unknown>): string | number | null {
  const id = message['id'];
  if (typeof id === 'string' || typeof id === 'number') {
    return id;
  }
  return null;
}

function handleToolsCall(
  message: Record<string, unknown>,
  ctx: ServerContext,
  id: string | number | null,
): RpcResponse {
  const rawParams = message['params'];
  const params =
    typeof rawParams === 'object' && rawParams !== null && !Array.isArray(rawParams)
      ? (rawParams as Record<string, unknown>)
      : {};

  const name = params['name'];
  if (typeof name !== 'string') {
    return fail(id, -32602, 'Invalid params: tool name is required');
  }
  if (name !== 'brief') {
    return fail(id, -32602, `Unknown tool: ${name}`);
  }

  // brief takes NO arguments. Any supplied key is an attempt to inject
  // pid/role/sender from the model and is rejected explicitly.
  const args = params['arguments'];
  if (args !== undefined) {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      return fail(id, -32602, 'brief takes no arguments');
    }
    const keys = Object.keys(args);
    if (keys.length > 0) {
      return fail(id, -32602, `brief takes no arguments (received: ${keys.join(',')})`);
    }
  }

  const payload = createBriefPayload(ctx);
  const record: JournalRecord = {
    ts: ctx.now().toISOString(),
    session_id: ctx.sessionId,
    profile: ctx.profile,
    method: 'tools/call',
    tool: 'brief',
    result: 'ok',
    nonce_sha256: sha256Hex(payload.nonce),
  };
  appendJournal(ctx.journalDir, record);

  return respond(id, {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: false,
  });
}

/** Build a stateful protocol handler bound to one server context. */
export function createProtocolHandler(ctx: ServerContext): (message: unknown) => RpcResponse | null {
  return function handle(message: unknown): RpcResponse | null {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return fail(null, -32600, 'Invalid Request');
    }
    const record = message as Record<string, unknown>;
    const method = record['method'];
    if (typeof method !== 'string') {
      return fail(extractId(record), -32600, 'Invalid Request: missing method');
    }
    const id = extractId(record);
    const isNotification = !('id' in record);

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
        return respond(id, { tools: [BRIEF_TOOL] });
      case 'tools/call':
        return handleToolsCall(record, ctx, id);
      default:
        if (isNotification) {
          return null;
        }
        return fail(id, -32601, `Method not found: ${method}`);
    }
  };
}

export interface RunOptions {
  readonly profile: Profile;
  readonly journalDir: string;
  readonly sessionId?: string;
  readonly now?: () => Date;
  readonly generateNonce?: () => string;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly onExit?: (code: number) => void;
}

export function createServerContext(opts: RunOptions): ServerContext {
  return {
    profile: opts.profile,
    sessionId: opts.sessionId ?? randomUUID(),
    journalDir: opts.journalDir,
    now: opts.now ?? (() => new Date()),
    generateNonce: opts.generateNonce ?? defaultNonce,
  };
}

/**
 * Run the stdio server. stdout carries protocol only; diagnostics go to stderr.
 * On EOF the process exits cleanly (no lingering handles).
 */
export function runStdioServer(opts: RunOptions): void {
  const ctx = createServerContext(opts);
  const handle = createProtocolHandler(ctx);
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const exit = opts.onExit ?? ((code: number) => process.exit(code));

  input.setEncoding('utf8');
  let buffer = '';
  input.on('data', (chunk: string) => {
    buffer += chunk;
    let index: number;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.trim() === '') {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        output.write(JSON.stringify(fail(null, -32700, 'Parse error')) + '\n');
        continue;
      }
      const response = handle(parsed);
      if (response !== null) {
        output.write(JSON.stringify(response) + '\n');
      }
    }
  });
  input.on('end', () => exit(0));
}

function main(): void {
  const profile = resolveProfile(process.env);
  if (profile === null) {
    process.stderr.write(
      `conclave-probe: ${PROFILE_ENV} must be "A" or "B" (missing or unknown profile rejected)\n`,
    );
    process.exit(2);
    return;
  }
  const root = projectRoot();
  const journalDir = resolveJournalDir(process.env, root);
  runStdioServer({ profile, journalDir });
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
