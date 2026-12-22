/**
 * Minimal stdio JSON-RPC client for the Conclave spikes (diagnostics only).
 *
 * Spawns a real child stdio server and talks newline-delimited JSON-RPC to it.
 * Used by the dialogue tests and by the D6 stand preflight. It is deliberately
 * small: initialize, notifications, request/response correlation, EOF.
 *
 * No network, no LLM.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export interface RpcMessage {
  readonly jsonrpc?: string;
  readonly id?: number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

export interface StdioClientOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

type Pending = { resolve: (message: RpcMessage) => void; reject: (error: Error) => void };

export class StdioClient {
  /** Every non-empty stdout line, in order (for protocol-only checks). */
  readonly stdoutLines: string[] = [];
  stderr = '';
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly exitPromise: Promise<number>;

  constructor(opts: StdioClientOptions) {
    const spawnOptions: {
      env?: NodeJS.ProcessEnv;
      cwd?: string;
      stdio: ['pipe', 'pipe', 'pipe'];
    } = { stdio: ['pipe', 'pipe', 'pipe'] };
    if (opts.env !== undefined) {
      spawnOptions.env = opts.env;
    }
    if (opts.cwd !== undefined) {
      spawnOptions.cwd = opts.cwd;
    }
    this.child = spawn(opts.command, [...opts.args], spawnOptions);
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.exitPromise = new Promise<number>((resolve) => {
      this.child.on('exit', (code) => resolve(code ?? -1));
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim() === '') {
        continue;
      }
      this.stdoutLines.push(line);
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        continue;
      }
      const id = message.id;
      if (typeof id === 'number' && this.pending.has(id)) {
        const slot = this.pending.get(id);
        this.pending.delete(id);
        slot?.resolve(message);
      }
    }
  }

  call(method: string, params: unknown): Promise<RpcMessage> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<RpcMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method: string, params: unknown): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  end(): void {
    this.child.stdin.end();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this.child.kill(signal);
  }

  waitExit(): Promise<number> {
    return this.exitPromise;
  }
}

/** Initialize a client and send the initialized notification. */
export async function initializeClient(
  client: StdioClient,
  name: string,
): Promise<{ protocolVersion: string; serverInfo: { name: string; version: string } }> {
  const init = await client.call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name, version: '0.0.0' },
  });
  if (init.error !== undefined) {
    throw new Error(`initialize failed: ${init.error.message}`);
  }
  client.notify('notifications/initialized', {});
  return init.result as { protocolVersion: string; serverInfo: { name: string; version: string } };
}
