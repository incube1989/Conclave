/**
 * Shared MCP/JSON-RPC 2.0 stdio framing for the Conclave integration spikes.
 *
 * Both the ARCH-003.1 probe server (`src/probe.ts`, a single `brief` tool) and
 * the ARCH-003.2 dialogue server (`src/dialogue.ts`, `brief`/`send`/`inbox`)
 * speak the same deliberately small subset of MCP over newline-delimited
 * stdio. Keeping the framing here avoids duplicating it and keeps the two
 * servers focused on their own tool semantics.
 *
 * This is NOT full MCP compliance (see Reports/ARCH-003.1-RESULT.md).
 */
export interface JsonRpcErrorBody {
  readonly code: number;
  readonly message: string;
}

export type RpcResponse =
  | { readonly jsonrpc: '2.0'; readonly id: string | number | null; readonly result: unknown }
  | { readonly jsonrpc: '2.0'; readonly id: string | number | null; readonly error: JsonRpcErrorBody };

export function respond(id: string | number | null, result: unknown): RpcResponse {
  return { jsonrpc: '2.0', id, result };
}

export function fail(id: string | number | null, code: number, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/** Extract a JSON-RPC id from an arbitrary parsed message (null when absent). */
export function extractId(message: unknown): string | number | null {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) {
    return null;
  }
  const id = (message as Record<string, unknown>)['id'];
  if (typeof id === 'string' || typeof id === 'number') {
    return id;
  }
  return null;
}

/**
 * A protocol handler. Returning `null` means "no response" (notification).
 * A Promise return lets a handler wait (e.g. a long-poll `inbox`) without
 * blocking the read loop; responses are written when they resolve.
 */
export type RpcHandler = (message: unknown) => RpcResponse | null | Promise<RpcResponse | null>;

export interface ServeStdioOptions {
  readonly handle: RpcHandler;
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  readonly onExit?: (code: number) => void;
  /** Called once on EOF before exit, so pending work can release timers. */
  readonly onClose?: () => void;
}

/**
 * Run the newline-delimited stdio JSON-RPC loop. stdout carries protocol only;
 * diagnostics must go to stderr. On EOF the loop closes and the process exits.
 */
export function serveStdio(opts: ServeStdioOptions): void {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const exit = opts.onExit ?? ((code: number) => process.exit(code));
  input.setEncoding('utf8');
  let buffer = '';
  let closed = false;

  const write = (response: RpcResponse | null): void => {
    if (response === null || closed) {
      return;
    }
    output.write(JSON.stringify(response) + '\n');
  };

  const dispatch = (parsed: unknown): void => {
    let outcome: RpcResponse | null | Promise<RpcResponse | null>;
    try {
      outcome = opts.handle(parsed);
    } catch (error) {
      write(fail(extractId(parsed), -32603, `Internal error: ${(error as Error).message}`));
      return;
    }
    if (outcome instanceof Promise) {
      outcome.then(write).catch((error: unknown) => {
        write(fail(extractId(parsed), -32603, `Internal error: ${(error as Error).message}`));
      });
    } else {
      write(outcome);
    }
  };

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
        write(fail(null, -32700, 'Parse error'));
        continue;
      }
      dispatch(parsed);
    }
  });
  input.on('end', () => {
    closed = true;
    opts.onClose?.();
    exit(0);
  });
}
