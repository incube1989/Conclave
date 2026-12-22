/**
 * ARCH-003.2 · stand lifecycle + cleanup-safety tests (R2, R4).
 *
 * Uses an isolated STAND_ROOT and a scripted local executable (test/stub-src-do)
 * as the `src` binary — NO provider, NO LLM. Verifies:
 *   --prepare creates a new stand; --live loads it exactly once; --verify reads
 *   the stored result; --clean touches only the named run; run_id is validated
 *   for every operation.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STAND_CLI = path.resolve(HERE, '..', 'scripts', 'dialogue-stand.js');
const STUB = path.resolve(HERE, 'stub-src-do.js');

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runStand(standRoot: string, args: readonly string[]): RunResult {
  const result = spawnSync(process.execPath, [STAND_CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CONCLAVE_STAND_ROOT: standRoot },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function makeWrapper(base: string): string {
  const wrapper = path.join(base, 'stub-src.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${STUB}" "$@"\n`, 'utf8');
  chmodSync(wrapper, 0o755);
  return wrapper;
}

test('R2/R4: full stand lifecycle with a scripted (no-LLM) executable', { timeout: 60000 }, async () => {
  const base = tmpDir('conclave-lifecycle-');
  const standRoot = path.join(base, 'stand');
  const sentinel = path.join(base, 'sentinel.txt');
  mkdirSync(standRoot, { recursive: true });
  writeFileSync(sentinel, 'keep me', 'utf8');
  const wrapper = makeWrapper(base);
  const runDir = path.join(standRoot, 'lifecycle-1');

  try {
    // --prepare creates a NEW stand.
    const prepared = runStand(standRoot, ['--prepare', '--run-id', 'lifecycle-1']);
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.ok(existsSync(path.join(runDir, 'run.json')));

    // A second --prepare with the same id is refused (no overwrite).
    assert.notEqual(runStand(standRoot, ['--prepare', '--run-id', 'lifecycle-1']).status, 0);

    // --live loads the prepared stand and runs exactly once (no re-prepare).
    const live = runStand(standRoot, ['--live', '--run-id', 'lifecycle-1', '--src', wrapper]);
    assert.equal(live.status, 0, live.stderr + live.stdout);
    assert.ok(existsSync(path.join(runDir, 'out', 'evidence.json')));

    // A second paid launch of the same run_id is refused.
    assert.equal(runStand(standRoot, ['--live', '--run-id', 'lifecycle-1', '--src', wrapper]).status, 2);

    // --verify re-checks the stored result.
    const verify = runStand(standRoot, ['--verify', '--run-id', 'lifecycle-1']);
    assert.equal(verify.status, 0, verify.stderr + verify.stdout);
    assert.equal((JSON.parse(verify.stdout) as { status: string }).status, 'PASS');

    // R3: no prompts, labels or raw output are persisted.
    assert.ok(!existsSync(path.join(runDir, 'labels.json')));
    assert.ok(!existsSync(path.join(runDir, 'a', 'task.txt')));
    assert.ok(!existsSync(path.join(runDir, 'b', 'task.txt')));
    assert.deepEqual(
      readdirSync(path.join(runDir, 'out')).sort(),
      ['evidence.json', 'verify.json'],
    );

    // R4: run_id validation — nothing outside the named run is touched.
    for (const bad of ['..', '.', 'foo/bar', '/tmp/evil']) {
      const result = runStand(standRoot, ['--clean', '--run-id', bad]);
      assert.notEqual(result.status, 0, `clean ${bad} must be refused`);
    }
    assert.ok(existsSync(sentinel), 'sentinel outside the stand root must survive');
    assert.ok(existsSync(standRoot), 'stand root must survive');

    // Unknown run ids are rejected for --verify/--live.
    assert.notEqual(runStand(standRoot, ['--verify', '--run-id', 'nope']).status, 0);
    assert.notEqual(runStand(standRoot, ['--live', '--run-id', 'nope', '--src', wrapper]).status, 0);

    // --clean removes only the named run.
    assert.equal(runStand(standRoot, ['--clean', '--run-id', 'lifecycle-1']).status, 0);
    assert.ok(!existsSync(runDir));
    assert.ok(existsSync(sentinel));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('R4: --clean refuses a traversal id and keeps the sentinel', () => {
  const base = tmpDir('conclave-clean-safe-');
  const standRoot = path.join(base, 'stand');
  mkdirSync(standRoot, { recursive: true });
  const sentinel = path.join(base, 'sentinel.txt');
  writeFileSync(sentinel, 'keep', 'utf8');
  try {
    const result = runStand(standRoot, ['--clean', '--run-id', '../sentinel']);
    assert.notEqual(result.status, 0);
    assert.ok(existsSync(sentinel));
    // The evidence file, if any, is never written by the stand.
    assert.ok(!readFileSync(sentinel, 'utf8').includes('x'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
