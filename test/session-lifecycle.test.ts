/**
 * ARCH-003.3 · session-resume stand lifecycle tests (T1/T2/T5/T6).
 *
 * Uses an isolated STAND_ROOT and a scripted local executable (test/stub-session)
 * as the `src` binary — NO provider, NO LLM. The stub spawns REAL child MCP
 * servers, so the exchange (A1 -> pause -> B -> signal -> A2) is genuine at the
 * transport level. Verifies the lifecycle, the single activation, the negative
 * stream-id modes, the no-signal blocker, the budget kill and cleanup safety.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_CLI = path.resolve(HERE, '..', 'scripts', 'session-stand.js');
const STUB = path.resolve(HERE, 'stub-session.js');

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runStand(standRoot: string, args: readonly string[], extraEnv: NodeJS.ProcessEnv = {}): RunResult {
  const result = spawnSync(process.execPath, [STAND_CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CONCLAVE_STAND_ROOT: standRoot, ...extraEnv },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function makeWrapper(base: string): string {
  const wrapper = path.join(base, 'stub-src.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, 'utf8');
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function runStandAsync(env: NodeJS.ProcessEnv, args: readonly string[]): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [STAND_CLI, ...args], { env, stdio: 'ignore' });
    child.on('exit', (code) => resolve(code));
  });
}

/** Read the two synthetic room texts. */
function roomTexts(roomDir: string): string[] {
  return readdirSync(roomDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(path.join(roomDir, name), 'utf8')) as { text: string })
    .map((m) => m.text);
}

test('T1/T2: full A1 -> pause -> B -> signal -> A2 lifecycle with a scripted CLI', { timeout: 60000 }, () => {
  // T1: isolated dirs WITH SPACES; A and B run from separate cwd (a/ and b/).
  const base = tmpDir('conclave session ');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams };
  const runDir = path.join(standRoot, 'lifecycle-1');
  try {
    // --prepare creates a NEW stand (no provider).
    const prepared = runStand(standRoot, ['--prepare', '--run-id', 'lifecycle-1', '--pause-ms', '50', '--timeout-ms', '30000'], env);
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.ok(existsSync(path.join(runDir, 'run.json')));
    assert.notEqual(runStand(standRoot, ['--prepare', '--run-id', 'lifecycle-1'], env).status, 0);

    // --live loads the prepared stand and runs once.
    const live = runStand(standRoot, ['--live', '--run-id', 'lifecycle-1', '--src', wrapper], env);
    assert.equal(live.status, 0, live.stderr + live.stdout);
    assert.ok(existsSync(path.join(runDir, 'out', 'evidence.json')));
    assert.ok(existsSync(path.join(runDir, 'out', 'processes.json')));
    // R3: no prompts, labels or raw output are persisted.
    assert.ok(!existsSync(path.join(runDir, 'labels.json')));
    assert.deepEqual(
      readdirSync(path.join(runDir, 'out')).sort(),
      ['evidence.json', 'live.lock', 'processes.json', 'verify.json'],
    );

    // Exactly one activation, bound to participant A.
    const acts = readdirSync(path.join(runDir, 'activations'));
    assert.equal(acts.length, 1, `activations=${acts.join(',')}`);
    assert.match(acts[0] as string, /^lifecycle-1\.A\./);

    // --verify re-checks the stored result (PASS).
    const verify = runStand(standRoot, ['--verify', '--run-id', 'lifecycle-1'], env);
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);
    assert.equal((JSON.parse(verify.stdout) as { status: string }).status, 'PASS');

    // A second paid launch of the same run_id is refused.
    assert.equal(runStand(standRoot, ['--live', '--run-id', 'lifecycle-1', '--src', wrapper], env).status, 2);

    // label1 (the memory label) must not appear anywhere in the room: only two
    // distinct 128-bit labels exist across Q and R (label2 and label3).
    const tokens = new Set(roomTexts(path.join(runDir, 'room')).flatMap((t) => t.match(/[0-9a-f]{32}/g) ?? []));
    assert.equal(tokens.size, 2, `distinct labels in room = ${tokens.size}`);

    // Sanitized process diagnostics: client lifecycles and MCP pids only.
    const proc = JSON.parse(readFileSync(path.join(runDir, 'out', 'processes.json'), 'utf8')) as {
      clients: Array<{ label: string; kind: string; lifetime_ms: number | null }>;
      mcp_starts: Array<{ pid: number | null; ppid: number | null }>;
    };
    for (const label of ['A1', 'B', 'A2']) {
      assert.ok(proc.clients.some((c) => c.label === label && c.kind === 'client'), `missing client ${label}`);
    }
    assert.ok(proc.mcp_starts.length >= 2, 'expected MCP start events');
    assert.ok(proc.mcp_starts.every((s) => s.pid === null || Number.isInteger(s.pid)));

    // --clean removes ONLY the named run.
    assert.equal(runStand(standRoot, ['--clean', '--run-id', 'lifecycle-1'], env).status, 0);
    assert.ok(!existsSync(runDir));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T3: new / fork stream modes never PASS', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-modes-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams };
  try {
    for (const mode of ['new', 'fork', 'last']) {
      const rid = `mode-${mode}`;
      assert.equal(runStand(standRoot, ['--prepare', '--run-id', rid, '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
      const live = runStand(standRoot, ['--live', '--run-id', rid, '--src', wrapper, '--a2-session-mode', mode], env);
      assert.equal(live.status, 1, `mode=${mode}: ${live.stdout}${live.stderr}`);
      const verify = runStand(standRoot, ['--verify', '--run-id', rid], env);
      assert.equal(verify.status, 1, `mode=${mode} verify`);
    }
    // A missing observable A1 id excludes PASS (blocker => INCONCLUSIVE).
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'no-id', '--pause-ms', '20', '--timeout-ms', '5000'], env).status, 0);
    const noId = runStand(standRoot, ['--live', '--run-id', 'no-id', '--src', wrapper], { ...env, CONCLAVE_STUB_NO_STREAM_ID: '1' });
    assert.equal(noId.status, 3, noId.stdout + noId.stderr);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'no-id'], env).status, 3);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T5: no linked answer => INCONCLUSIVE and no activation', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-nosignal-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_NO_ANSWER: '1' };
  const runDir = path.join(standRoot, 'no-answer');
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'no-answer', '--pause-ms', '20', '--timeout-ms', '2500'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'no-answer', '--src', wrapper], env);
    assert.equal(live.status, 3, live.stdout + live.stderr);
    assert.equal(readdirSync(path.join(runDir, 'activations')).length, 0, 'no signal must not activate A2');
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'no-answer'], env).status, 3);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T6: concurrent --live launches exactly one scenario', { timeout: 60000 }, async () => {
  const base = tmpDir('conclave-session-race-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { ...process.env, CONCLAVE_STAND_ROOT: standRoot, CONCLAVE_STUB_STREAM_DIR: streams };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'race-1', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const [c1, c2] = await Promise.all([
      runStandAsync(env, ['--live', '--run-id', 'race-1', '--src', wrapper]),
      runStandAsync(env, ['--live', '--run-id', 'race-1', '--src', wrapper]),
    ]);
    const codes = [c1, c2];
    assert.equal(codes.filter((c) => c === 0).length, 1, `codes=${codes.join(',')}`);
    assert.equal(codes.filter((c) => c === 2).length, 1, `codes=${codes.join(',')}`);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'race-1'], env).status, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T6: a timed-out run persists budgetExceeded and --verify stays FAIL', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-budget-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'budget-1', '--timeout-ms', '1'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'budget-1', '--src', wrapper], env);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    const evidence = JSON.parse(
      readFileSync(path.join(standRoot, 'budget-1', 'out', 'evidence.json'), 'utf8'),
    ) as { budgetExceeded?: boolean };
    assert.equal(evidence.budgetExceeded, true);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'budget-1'], env).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T6: a non-zero A2 exit is FAIL', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-fail-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_FAIL_ROLE: 'A2' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'fail-1', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'fail-1', '--src', wrapper], env);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'fail-1'], env).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T1: --clean refuses a traversal id and keeps the sentinel', () => {
  const base = tmpDir('conclave-session-clean-');
  const standRoot = path.join(base, 'stand');
  mkdirSync(standRoot, { recursive: true });
  const sentinel = path.join(base, 'sentinel.txt');
  writeFileSync(sentinel, 'keep', 'utf8');
  try {
    const result = runStand(standRoot, ['--clean', '--run-id', '../sentinel']);
    assert.notEqual(result.status, 0);
    assert.ok(existsSync(sentinel));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
