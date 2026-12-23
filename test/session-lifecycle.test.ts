/**
 * ARCH-003.3 · session-resume stand lifecycle tests (T1–T6, R1–R6).
 *
 * Uses an isolated STAND_ROOT and a scripted local executable (test/stub-session)
 * as the `src` binary — NO provider, NO LLM. The stub spawns REAL child MCP
 * servers, so the exchange (A1 -> pause -> B -> signal -> A2) is genuine at the
 * transport level. Verifies the lifecycle, the single activation, stream
 * independence (R1), the time budget (R2), JSON shape diagnostics (R3),
 * anonymisation (R4), process diagnostics (R5), fail-fast and launch counts (R6).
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
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_CLI = path.resolve(HERE, '..', 'scripts', 'session-stand.js');
const STUB = path.resolve(HERE, 'stub-session.js');

/** R4.2/R6.2 label-boundary fixtures exercised by the stand. */
const LEAK_MODES = ['bare', 'prefix', 'suffix', 'embedded', 'letters'] as const;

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

function roomTexts(roomDir: string): string[] {
  return readdirSync(roomDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => JSON.parse(readFileSync(path.join(roomDir, name), 'utf8')) as { text: string })
    .map((m) => m.text);
}

/** Launch counter entries (roles) recorded by the stub, or [] when absent. */
function launches(counter: string): string[] {
  if (!existsSync(counter)) {
    return [];
  }
  return readFileSync(counter, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

/** Concatenate every JSON/JSONL text artifact under a directory. */
function readAllText(dir: string): string {
  if (!existsSync(dir)) {
    return '';
  }
  let acc = '';
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) {
      acc += readAllText(file);
    } else {
      acc += readFileSync(file, 'utf8');
    }
  }
  return acc;
}

/** Raw label1 values recorded in the stub's stream store (the secret labels). */
function rawMemoryLabels(streams: string): string[] {
  if (!existsSync(streams)) {
    return [];
  }
  const labels = new Set<string>();
  for (const name of readdirSync(streams)) {
    const stream = JSON.parse(readFileSync(path.join(streams, name), 'utf8')) as {
      memory?: { label1?: string };
    };
    if (typeof stream.memory?.label1 === 'string' && stream.memory.label1 !== '') {
      labels.add(stream.memory.label1);
    }
  }
  return [...labels];
}

test('T1/T2: full A1 -> pause -> B -> signal -> A2 lifecycle with a scripted CLI', { timeout: 60000 }, () => {
  // T1: isolated dirs WITH SPACES; A and B run from separate cwd (a/ and b/).
  const base = tmpDir('conclave session ');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter };
  const runDir = path.join(standRoot, 'lifecycle-1');
  try {
    const prepared = runStand(standRoot, ['--prepare', '--run-id', 'lifecycle-1', '--pause-ms', '50', '--timeout-ms', '30000'], env);
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.ok(existsSync(path.join(runDir, 'run.json')));
    assert.notEqual(runStand(standRoot, ['--prepare', '--run-id', 'lifecycle-1'], env).status, 0);

    const live = runStand(standRoot, ['--live', '--run-id', 'lifecycle-1', '--src', wrapper], env);
    assert.equal(live.status, 0, live.stderr + live.stdout);
    // Exactly three client launches (A1, B, A2), no retries.
    assert.deepEqual(launches(counter), ['A1', 'B', 'A2']);

    // R3: sanitized JSON shape diagnostics are written.
    assert.ok(existsSync(path.join(runDir, 'out', 'json-shape.json')));
    // R5: sanitized process diagnostics with MCP start/end pairing.
    const proc = JSON.parse(readFileSync(path.join(runDir, 'out', 'processes.json'), 'utf8')) as {
      clients: Array<{ label: string; kind: string }>;
      mcp_processes: Array<{ end_observed: boolean; lifetime_ms: number | null; session_id_sha256: string }>;
      mcp_alive_after_run: Array<{ alive_after_run: boolean | null }>;
      background_server_before: { queried: boolean; state?: string };
    };
    for (const label of ['A1', 'B', 'A2']) {
      assert.ok(proc.clients.some((c) => c.label === label && c.kind === 'client'), `missing client ${label}`);
    }
    assert.ok(proc.mcp_processes.length >= 2, 'expected MCP processes');
    assert.ok(proc.mcp_processes.some((p) => p.end_observed), 'expected at least one observed MCP end');
    assert.ok(proc.mcp_processes.every((p) => /^[0-9a-f]{64}$/.test(p.session_id_sha256)));
    assert.ok(proc.mcp_alive_after_run.every((p) => p.alive_after_run !== true), 'own MCP processes must not linger');
    assert.equal(proc.background_server_before.queried, false);
    assert.equal(proc.background_server_before.state, 'UNKNOWN');

    // R3: the shape report records names/types only, never values.
    const shape = readFileSync(path.join(runDir, 'out', 'json-shape.json'), 'utf8');
    assert.ok(shape.includes('a1') && shape.includes('a2'));

    // R4: raw external stream ids and raw labels never appear in any artifact.
    const streamIds = readdirSync(streams).filter((n) => n.endsWith('.json')).map((n) => n.slice(0, -'.json'.length));
    const allArtifacts = readAllText(runDir);
    for (const id of streamIds) {
      assert.ok(!allArtifacts.includes(id), `raw stream id leaked into artifacts: ${id}`);
    }
    const outText = readAllText(path.join(runDir, 'out'));
    const rawLabels = new Set<string>();
    for (const name of readdirSync(streams)) {
      const stream = JSON.parse(readFileSync(path.join(streams, name), 'utf8')) as { memory?: { label1?: string } };
      if (stream.memory?.label1 !== undefined) rawLabels.add(stream.memory.label1);
    }
    for (const text of roomTexts(path.join(runDir, 'room'))) {
      for (const token of text.match(/[0-9a-f]{32}/g) ?? []) rawLabels.add(token);
    }
    assert.ok(rawLabels.size >= 3, 'expected three distinct raw labels');
    for (const label of rawLabels) {
      assert.ok(!outText.includes(label), `raw label leaked into out/: ${label}`);
    }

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

    // --clean removes ONLY the named run.
    assert.equal(runStand(standRoot, ['--clean', '--run-id', 'lifecycle-1'], env).status, 0);
    assert.ok(!existsSync(runDir));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R1: B stream colliding with A1 never PASSes', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r1-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_B_COPY_A_STREAM: '1' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r1', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r1', '--src', wrapper], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    // Fail-fast: A2 must not be launched when B is not independent.
    assert.ok(!launches(counter).includes('A2'), `A2 launched: ${launches(counter).join(',')}`);
    assert.notEqual(runStand(standRoot, ['--verify', '--run-id', 'r1'], env).status, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R2: a pause that exceeds the budget never launches B', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r2-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter };
  try {
    // The architect's repro: budget 600 ms, pause 1100 ms.
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r2', '--timeout-ms', '600', '--pause-ms', '1100'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r2', '--src', wrapper], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    const roles = launches(counter);
    assert.ok(!roles.includes('B'), `B was launched after the budget: ${roles.join(',')}`);
    const evidence = JSON.parse(readFileSync(path.join(standRoot, 'r2', 'out', 'evidence.json'), 'utf8')) as { budgetExceeded?: boolean };
    assert.equal(evidence.budgetExceeded, true);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'r2'], env).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R6: fail-fast before B when A1 publishes no question', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r6a-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_NO_QUESTION: '1' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r6a', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r6a', '--src', wrapper], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    assert.deepEqual(launches(counter), ['A1'], 'no B quota spent after A1 published no question');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R6: a missing executable is handled without spending quota', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r6b-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r6b', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r6b', '--src', path.join(base, 'does-not-exist')], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    assert.deepEqual(launches(counter), []);
    const evidence = JSON.parse(readFileSync(path.join(standRoot, 'r6b', 'out', 'evidence.json'), 'utf8')) as { aborted?: string };
    assert.match(String(evidence.aborted), /spawn failed/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R6: a failing B stops before A2', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r6c-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_FAIL_ROLE: 'B' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r6c', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r6c', '--src', wrapper], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    assert.deepEqual(launches(counter), ['A1', 'B'], 'A2 quota must not be spent after B failed');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('T3: new / fork / last stream modes never PASS', { timeout: 60000 }, () => {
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
      assert.equal(runStand(standRoot, ['--verify', '--run-id', rid], env).status, 1, `mode=${mode} verify`);
    }
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'no-id', '--pause-ms', '20', '--timeout-ms', '5000'], env).status, 0);
    const noId = runStand(standRoot, ['--live', '--run-id', 'no-id', '--src', wrapper], { ...env, CONCLAVE_STUB_NO_STREAM_ID: '1' });
    assert.equal(noId.status, 3, noId.stdout + noId.stderr);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'no-id'], env).status, 3);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R3: a tagged JSON string in a text field of a confirmed event PASSes', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-nested-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_FINAL_MODE: 'nested_text' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'nested', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'nested', '--src', wrapper], env);
    assert.equal(live.status, 0, live.stdout + live.stderr);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R3.1: a tagged result only inside a tool/unknown event never PASSes', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r31-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  try {
    for (const mode of ['tool', 'unknown']) {
      const rid = `r31-${mode}`;
      const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_FINAL_MODE: mode };
      assert.equal(runStand(standRoot, ['--prepare', '--run-id', rid, '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
      const live = runStand(standRoot, ['--live', '--run-id', rid, '--src', wrapper], env);
      assert.equal(live.status, 3, `mode=${mode}: ${live.stdout}${live.stderr}`);
      assert.equal(runStand(standRoot, ['--verify', '--run-id', rid], env).status, 3, `mode=${mode} verify`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R4.2: a leaked conclusion is redacted for every label boundary; re-verify stays FAIL', { timeout: 120000 }, () => {
  const base = tmpDir('conclave-session-r42-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  try {
    for (const mode of LEAK_MODES) {
      const rid = `r42-${mode}`;
      const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_CONCLUSION_LEAK: mode };
      const runDir = path.join(standRoot, rid);
      assert.equal(runStand(standRoot, ['--prepare', '--run-id', rid, '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
      const live = runStand(standRoot, ['--live', '--run-id', rid, '--src', wrapper], env);
      assert.equal(live.status, 1, `mode=${mode}: ${live.stdout}${live.stderr}`);
      // The raw memory label must NOT be in any artifact; only the leak FACT is kept.
      const outText = readAllText(path.join(runDir, 'out'));
      for (const label of rawMemoryLabels(streams)) {
        assert.ok(!outText.includes(label), `mode=${mode}: raw label leaked into out/: ${label}`);
      }
      const evidence = JSON.parse(readFileSync(path.join(runDir, 'out', 'evidence.json'), 'utf8')) as {
        a2ConclusionLabelLeak?: boolean;
        a2FinalResult?: { result?: { conclusion?: string } };
      };
      assert.equal(evidence.a2ConclusionLabelLeak, true, `mode=${mode}`);
      assert.ok(!String(evidence.a2FinalResult?.result?.conclusion).match(/[0-9a-f]{32}/), `mode=${mode}: conclusion must be redacted`);
      assert.equal(runStand(standRoot, ['--verify', '--run-id', rid], env).status, 1, `mode=${mode} verify`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R6.2: a label1 leak in the question aborts before B for every label boundary', { timeout: 120000 }, () => {
  const base = tmpDir('conclave-session-r62q-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  try {
    for (const mode of LEAK_MODES) {
      const rid = `r62q-${mode}`;
      const counter = path.join(base, `counter-q-${mode}.txt`);
      const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_Q_LEAK_LABEL1: mode };
      const runDir = path.join(standRoot, rid);
      assert.equal(runStand(standRoot, ['--prepare', '--run-id', rid, '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
      const live = runStand(standRoot, ['--live', '--run-id', rid, '--src', wrapper], env);
      assert.equal(live.status, 1, `mode=${mode}: ${live.stdout}${live.stderr}`);
      assert.deepEqual(launches(counter), ['A1'], `mode=${mode}: B quota must not be spent after a leaking question`);
      // R4.2: the raw memory label is scrubbed from the synthetic room and never
      // reaches any artifact.
      const labels = rawMemoryLabels(streams);
      const outText = readAllText(path.join(runDir, 'out'));
      for (const label of labels) {
        assert.ok(!outText.includes(label), `mode=${mode}: raw label leaked into out/: ${label}`);
      }
      for (const text of roomTexts(path.join(runDir, 'room'))) {
        for (const label of labels) {
          assert.ok(!text.includes(label), `mode=${mode}: raw label left in the room`);
        }
      }
      const evidence = JSON.parse(readFileSync(path.join(runDir, 'out', 'evidence.json'), 'utf8')) as { labelViolation?: string };
      assert.match(String(evidence.labelViolation), /question rejected before B/);
      assert.ok(!labels.some((label) => String(evidence.labelViolation).includes(label)), `mode=${mode}: violation must not carry the raw label`);
      assert.equal(runStand(standRoot, ['--verify', '--run-id', rid], env).status, 1, `mode=${mode} verify`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R6.2: a label1 leak in the answer aborts before A2 for every label boundary', { timeout: 120000 }, () => {
  const base = tmpDir('conclave-session-r62r-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  try {
    for (const mode of LEAK_MODES) {
      const rid = `r62r-${mode}`;
      const counter = path.join(base, `counter-r-${mode}.txt`);
      const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_R_LEAK_LABEL1: mode };
      const runDir = path.join(standRoot, rid);
      assert.equal(runStand(standRoot, ['--prepare', '--run-id', rid, '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
      const live = runStand(standRoot, ['--live', '--run-id', rid, '--src', wrapper], env);
      assert.equal(live.status, 1, `mode=${mode}: ${live.stdout}${live.stderr}`);
      assert.deepEqual(launches(counter), ['A1', 'B'], `mode=${mode}: A2 quota must not be spent after a leaking answer`);
      // R4.2: the raw memory label is scrubbed from the synthetic room and never
      // reaches any artifact.
      const labels = rawMemoryLabels(streams);
      const outText = readAllText(path.join(runDir, 'out'));
      for (const label of labels) {
        assert.ok(!outText.includes(label), `mode=${mode}: raw label leaked into out/: ${label}`);
      }
      for (const text of roomTexts(path.join(runDir, 'room'))) {
        for (const label of labels) {
          assert.ok(!text.includes(label), `mode=${mode}: raw label left in the room`);
        }
      }
      const evidence = JSON.parse(readFileSync(path.join(runDir, 'out', 'evidence.json'), 'utf8')) as { labelViolation?: string };
      assert.match(String(evidence.labelViolation), /answer rejected before A2/);
      assert.ok(!labels.some((label) => String(evidence.labelViolation).includes(label)), `mode=${mode}: violation must not carry the raw label`);
      assert.equal(runStand(standRoot, ['--verify', '--run-id', rid], env).status, 1, `mode=${mode} verify`);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R4.3: a leak combined with a missing stream id is still scrubbed and recorded', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r43a-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_Q_LEAK_LABEL1: 'prefix', CONCLAVE_STUB_NO_STREAM_ID: '1' };
  const runDir = path.join(standRoot, 'r43a');
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r43a', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r43a', '--src', wrapper], env);
    // The stop reason is a missing stream id, but the leaked label is a violation.
    assert.equal(live.status, 1, live.stdout + live.stderr);
    const labels = rawMemoryLabels(streams);
    assert.ok(labels.length >= 1, 'expected at least one raw memory label');
    for (const text of roomTexts(path.join(runDir, 'room'))) {
      for (const label of labels) {
        assert.ok(!text.includes(label), 'the leaked label must be scrubbed from the room');
      }
    }
    const outText = readAllText(path.join(runDir, 'out'));
    for (const label of labels) {
      assert.ok(!outText.includes(label), `raw label leaked into out/: ${label}`);
    }
    const evidence = JSON.parse(readFileSync(path.join(runDir, 'out', 'evidence.json'), 'utf8')) as { labelViolation?: string };
    assert.match(String(evidence.labelViolation), /memory label/);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'r43a'], env).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R4.3: a leak combined with a child failure is still scrubbed and recorded', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-session-r43b-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_Q_LEAK_LABEL1: 'prefix', CONCLAVE_STUB_FAIL_AFTER_QUESTION: '1' };
  const runDir = path.join(standRoot, 'r43b');
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'r43b', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'r43b', '--src', wrapper], env);
    // A1 publishes a leaking question then fails; cleanup must still run.
    assert.equal(live.status, 1, live.stdout + live.stderr);
    const labels = rawMemoryLabels(streams);
    for (const text of roomTexts(path.join(runDir, 'room'))) {
      for (const label of labels) {
        assert.ok(!text.includes(label), 'the leaked label must be scrubbed from the room');
      }
    }
    const evidence = JSON.parse(readFileSync(path.join(runDir, 'out', 'evidence.json'), 'utf8')) as { labelViolation?: string };
    assert.match(String(evidence.labelViolation), /memory label/);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'r43b'], env).status, 1);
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

test('FIX-01: the REAL OpenCode text/tool_use format still PASSes', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-fix01-opencode-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = {
    CONCLAVE_STUB_STREAM_DIR: streams,
    CONCLAVE_STUB_EVENT_FORMAT: 'opencode',
    CONCLAVE_STUB_FINAL_MODE: 'opencode',
  };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'oc', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'oc', '--src', wrapper], env);
    assert.equal(live.status, 0, live.stdout + live.stderr);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'oc'], env).status, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('FIX-01: a real-format error after the final text is FAIL', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-fix01-err-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = {
    CONCLAVE_STUB_STREAM_DIR: streams,
    CONCLAVE_STUB_EVENT_FORMAT: 'opencode',
    CONCLAVE_STUB_FINAL_MODE: 'opencode_error',
  };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'ocerr', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'ocerr', '--src', wrapper], env);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'ocerr'], env).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('FIX-01: a wrong A2 external stream id is FAIL', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-fix01-wrongid-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = {
    CONCLAVE_STUB_STREAM_DIR: streams,
    CONCLAVE_STUB_EVENT_FORMAT: 'opencode',
    CONCLAVE_STUB_FINAL_MODE: 'opencode',
    CONCLAVE_STUB_A2_WRONG_ID: '1',
  };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'ocid', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'ocid', '--src', wrapper], env);
    assert.equal(live.status, 1, live.stdout + live.stderr);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'ocid'], env).status, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('FIX-01: a missing MCP registration fails fast without spending quota', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-fix01-nomcp-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_NO_MCP: '1' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'nomcp', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'nomcp', '--src', wrapper], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    assert.deepEqual(launches(counter), [], 'no model quota after a missing MCP registration');
    const evidence = JSON.parse(
      readFileSync(path.join(standRoot, 'nomcp', 'out', 'evidence.json'), 'utf8'),
    ) as { aborted?: string };
    assert.match(String(evidence.aborted), /MCP preflight failed/);
    assert.equal(runStand(standRoot, ['--verify', '--run-id', 'nomcp'], env).status !== 0, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('FIX-01: a partial (foreign-only) MCP catalog fails fast', { timeout: 60000 }, () => {
  const base = tmpDir('conclave-fix01-foreign-');
  const standRoot = path.join(base, 'stand');
  const streams = path.join(base, 'streams');
  const counter = path.join(base, 'counter.txt');
  mkdirSync(standRoot, { recursive: true });
  const wrapper = makeWrapper(base);
  const env = { CONCLAVE_STUB_STREAM_DIR: streams, CONCLAVE_STUB_COUNTER: counter, CONCLAVE_STUB_MCP_FOREIGN: '1' };
  try {
    assert.equal(runStand(standRoot, ['--prepare', '--run-id', 'foreign', '--pause-ms', '20', '--timeout-ms', '30000'], env).status, 0);
    const live = runStand(standRoot, ['--live', '--run-id', 'foreign', '--src', wrapper], env);
    assert.notEqual(live.status, 0, live.stdout + live.stderr);
    assert.deepEqual(launches(counter), [], 'no model quota when only a foreign server is registered');
    const evidence = JSON.parse(
      readFileSync(path.join(standRoot, 'foreign', 'out', 'evidence.json'), 'utf8'),
    ) as { aborted?: string };
    assert.match(String(evidence.aborted), /MCP preflight failed/);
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
