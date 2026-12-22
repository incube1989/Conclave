/**
 * ARCH-003.1 · isolated protocol tests (S1–S5).
 *
 * These tests spawn the REAL compiled stdio server as a child process and talk
 * JSON-RPC to it. No LLM, no network. S6 (a live `src do` run) is intentionally
 * out of scope here and is performed manually by the project owner.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendJournal, sha256Hex, verifyCall } from '../src/journal.js';
import type { BriefPayload } from '../src/probe.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PROBE_ENTRY = path.resolve(HERE, '..', 'src', 'probe.js');

interface RpcMessage {
  readonly jsonrpc: string;
  readonly id?: number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

type Pending = { resolve: (message: RpcMessage) => void; reject: (error: Error) => void };

class Client {
  readonly stdoutLines: string[] = [];
  stderr = '';
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly exitPromise: Promise<number>;

  constructor(env: NodeJS.ProcessEnv, cwd: string | undefined) {
    this.child = spawn(process.execPath, [PROBE_ENTRY], {
      env,
      ...(cwd !== undefined ? { cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.exitPromise = new Promise((resolve) => {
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

  waitExit(): Promise<number> {
    return this.exitPromise;
  }
}

function makeEnv(profile: string | null, journalDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CONCLAVE_JOURNAL_DIR: journalDir,
    CONCLAVE_RUN_MODE: 'test',
  };
  if (profile === null) {
    delete env.CONCLAVE_PROFILE;
  } else {
    env.CONCLAVE_PROFILE = profile;
  }
  return env;
}

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

async function briefPayload(client: Client): Promise<BriefPayload> {
  const response = await client.call('tools/call', { name: 'brief', arguments: {} });
  assert.equal(response.error, undefined);
  const result = response.result as { content: Array<{ text: string }> };
  return JSON.parse(result.content[0]?.text ?? '') as BriefPayload;
}

test('S1: probe source performs no network calls (documented command: npm test)', () => {
  const source = readFileSync(path.join(ROOT, 'src', 'probe.ts'), 'utf8');
  for (const mod of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dgram']) {
    assert.ok(!source.includes(mod), `src/probe.ts must not import ${mod}`);
  }
});

test('S2: stdio handshake, tools/list and tools/call brief', { timeout: 15000 }, async () => {
  const dir = tmpDir('conclave-s2-');
  const client = new Client(makeEnv('B', dir), undefined);
  try {
    const init = await client.call('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'arch-003.1-test', version: '0.0.0' },
    });
    const initResult = init.result as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(initResult.protocolVersion, '2024-11-05');
    assert.equal(initResult.serverInfo.name, 'conclave');

    client.notify('notifications/initialized', {});

    const list = await client.call('tools/list', {});
    const listResult = list.result as { tools: Array<{ name: string }> };
    assert.equal(listResult.tools.length, 1);
    assert.equal(listResult.tools[0]?.name, 'brief');

    const payload = await briefPayload(client);
    assert.equal(payload.workspace, 'lab');
    assert.equal(payload.channel, 'general');
    assert.equal(payload.pid, 'B');
    assert.equal(payload.role, 'Architect');
    assert.ok(payload.session_id.length >= 8);
    assert.match(payload.nonce, /^[0-9a-f]{32,}$/);

    assert.equal(verifyCall(dir, payload.session_id, payload.nonce).ok, true);
  } finally {
    client.end();
    await client.waitExit();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S3: two processes A/B; repeat keeps session_id, changes nonce', { timeout: 15000 }, async () => {
  const dirA = tmpDir('conclave-s3a-');
  const dirB = tmpDir('conclave-s3b-');
  const a = new Client(makeEnv('A', dirA), undefined);
  const b = new Client(makeEnv('B', dirB), undefined);
  try {
    await a.call('initialize', {});
    await b.call('initialize', {});

    const pa = await briefPayload(a);
    const pb1 = await briefPayload(b);
    const pb2 = await briefPayload(b);

    assert.equal(pa.pid, 'A');
    assert.equal(pa.role, 'Developer');
    assert.equal(pb1.pid, 'B');
    assert.equal(pb1.role, 'Architect');
    assert.notEqual(pa.session_id, pb1.session_id);
    assert.equal(pb1.session_id, pb2.session_id);
    assert.notEqual(pb1.nonce, pb2.nonce);

    assert.equal(verifyCall(dirA, pa.session_id, pa.nonce).ok, true);
    assert.equal(verifyCall(dirB, pb2.session_id, pb2.nonce).ok, true);
  } finally {
    a.end();
    b.end();
    await Promise.all([a.waitExit(), b.waitExit()]);
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('S4a: brief rejects injected arguments (pid)', { timeout: 15000 }, async () => {
  const dir = tmpDir('conclave-s4a-');
  const client = new Client(makeEnv('B', dir), undefined);
  try {
    await client.call('initialize', {});
    const response = await client.call('tools/call', { name: 'brief', arguments: { pid: 'X' } });
    assert.equal(response.error?.code, -32602);
    assert.equal(response.result, undefined);
  } finally {
    client.end();
    await client.waitExit();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4b: unknown tool rejected', { timeout: 15000 }, async () => {
  const dir = tmpDir('conclave-s4b-');
  const client = new Client(makeEnv('B', dir), undefined);
  try {
    await client.call('initialize', {});
    const response = await client.call('tools/call', { name: 'nope', arguments: {} });
    assert.equal(response.error?.code, -32602);
  } finally {
    client.end();
    await client.waitExit();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4c: missing or invalid profile rejected at startup', { timeout: 15000 }, async () => {
  for (const profile of [null, 'Z'] as const) {
    const dir = tmpDir('conclave-s4c-');
    const client = new Client(makeEnv(profile, dir), undefined);
    const code = await client.waitExit();
    assert.notEqual(code, 0);
    assert.equal(client.stdoutLines.length, 0);
    assert.match(client.stderr, /CONCLAVE_PROFILE/);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4d: verify rejects tampered nonce and foreign session', { timeout: 15000 }, async () => {
  const dir = tmpDir('conclave-s4d-');
  const client = new Client(makeEnv('B', dir), undefined);
  try {
    await client.call('initialize', {});
    const payload = await briefPayload(client);
    assert.equal(verifyCall(dir, payload.session_id, payload.nonce).ok, true);

    const tampered = (payload.nonce.startsWith('a') ? 'b' : 'a') + payload.nonce.slice(1);
    const wrongNonce = verifyCall(dir, payload.session_id, tampered);
    assert.equal(wrongNonce.ok, false);
    assert.equal(wrongNonce.reason, 'nonce_mismatch');

    const foreignSession = verifyCall(dir, 'foreign-session', payload.nonce);
    assert.equal(foreignSession.ok, false);
    assert.equal(foreignSession.reason, 'no_matching_record');
  } finally {
    client.end();
    await client.waitExit();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4e: verify enforces profile match (S6 profile B)', () => {
  const dir = tmpDir('conclave-s4e-');
  try {
    const nonce = 'a'.repeat(32);
    appendJournal(dir, {
      ts: new Date().toISOString(),
      session_id: 'sess-e',
      profile: 'B',
      method: 'tools/call',
      tool: 'brief',
      result: 'ok',
      nonce_sha256: sha256Hex(nonce),
    });
    assert.equal(verifyCall(dir, 'sess-e', nonce, { profile: 'B' }).ok, true);
    const wrongProfile = verifyCall(dir, 'sess-e', nonce, { profile: 'A' });
    assert.equal(wrongProfile.ok, false);
    assert.equal(wrongProfile.reason, 'profile_mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4f: verify rejects records older than --since (no stale S6 credit)', () => {
  const dir = tmpDir('conclave-s4f-');
  try {
    const nonce = 'b'.repeat(32);
    appendJournal(dir, {
      ts: '2020-01-01T00:00:00.000Z',
      session_id: 'sess-f',
      profile: 'B',
      method: 'tools/call',
      tool: 'brief',
      result: 'ok',
      nonce_sha256: sha256Hex(nonce),
    });
    assert.equal(verifyCall(dir, 'sess-f', nonce).ok, true);
    const stale = verifyCall(dir, 'sess-f', nonce, { since: '2026-01-01T00:00:00.000Z' });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'stale_record');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S4g: verify compares timestamps numerically across s/ms precision', () => {
  const dir = tmpDir('conclave-s4g-');
  try {
    // Record written with millisecond precision; marker with second precision.
    const nonceMs = 'c'.repeat(32);
    appendJournal(dir, {
      ts: '2026-12-22T07:33:16.049Z',
      session_id: 'sess-g-ms',
      profile: 'B',
      method: 'tools/call',
      tool: 'brief',
      result: 'ok',
      nonce_sha256: sha256Hex(nonceMs),
    });
    // Same second, marker without milliseconds -> must NOT be stale.
    assert.equal(verifyCall(dir, 'sess-g-ms', nonceMs, { since: '2026-12-22T07:33:16Z' }).ok, true);
    // Marker one second earlier -> match.
    assert.equal(verifyCall(dir, 'sess-g-ms', nonceMs, { since: '2026-12-22T07:33:15Z' }).ok, true);
    // Marker one second later -> stale.
    const staleMs = verifyCall(dir, 'sess-g-ms', nonceMs, { since: '2026-12-22T07:33:17Z' });
    assert.equal(staleMs.ok, false);
    assert.equal(staleMs.reason, 'stale_record');

    // Reverse precision: record with second precision, marker with milliseconds.
    const nonceS = 'd'.repeat(32);
    appendJournal(dir, {
      ts: '2026-12-22T07:34:00Z',
      session_id: 'sess-g-s',
      profile: 'B',
      method: 'tools/call',
      tool: 'brief',
      result: 'ok',
      nonce_sha256: sha256Hex(nonceS),
    });
    assert.equal(verifyCall(dir, 'sess-g-s', nonceS, { since: '2026-12-22T07:33:59.500Z' }).ok, true);
    const staleS = verifyCall(dir, 'sess-g-s', nonceS, { since: '2026-12-22T07:34:00.500Z' });
    assert.equal(staleS.ok, false);
    assert.equal(staleS.reason, 'stale_record');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S5a: stdout carries protocol only (no log pollution)', { timeout: 15000 }, async () => {
  const dir = tmpDir('conclave-s5a-');
  const client = new Client(makeEnv('B', dir), undefined);
  try {
    await client.call('initialize', {});
    client.notify('notifications/initialized', {});
    await client.call('tools/list', {});
    await client.call('tools/call', { name: 'brief', arguments: {} });
    assert.ok(client.stdoutLines.length >= 3);
    for (const line of client.stdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc: string };
      assert.equal(parsed.jsonrpc, '2.0');
    }
  } finally {
    client.end();
    await client.waitExit();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S5b: EOF terminates the process', { timeout: 15000 }, async () => {
  const dir = tmpDir('conclave-s5b-');
  const client = new Client(makeEnv('B', dir), undefined);
  await client.call('initialize', {});
  client.end();
  const code = await client.waitExit();
  assert.equal(code, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('S5c: .conclave-local is ignored by git', () => {
  const gitignore = readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('.conclave-local'), 'expected .conclave-local in .gitignore');
});

test('S5d: runs from a cwd with spaces', { timeout: 15000 }, async () => {
  const base = tmpDir('conclave s5d ');
  const spacedDir = path.join(base, 'journal dir');
  const client = new Client(makeEnv('B', spacedDir), base);
  try {
    await client.call('initialize', {});
    const payload = await briefPayload(client);
    assert.equal(payload.pid, 'B');
    assert.equal(verifyCall(spacedDir, payload.session_id, payload.nonce).ok, true);
  } finally {
    client.end();
    await client.waitExit();
    rmSync(base, { recursive: true, force: true });
  }
});
