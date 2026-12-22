/**
 * ARCH-003.2 · verify-dialogue CLI smoke test.
 *
 * Seeds a synthetic room + journals, writes an evidence file and runs the real
 * compiled CLI, checking the PASS/FAIL/INCONCLUSIVE exit codes.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendEvent, sha256Hex } from '../src/journal.js';
import { createRoomMessage, publishMessage, type RoomMessage } from '../src/room.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'scripts', 'verify-dialogue.js');

const A_LABEL = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const B_LABEL = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const SINCE = '2026-12-22T10:00:00.000Z';

function at(second: number): string {
  return `2026-12-22T10:00:${String(second).padStart(2, '0')}.000Z`;
}

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

interface Seed {
  readonly room: string;
  readonly journalA: string;
  readonly journalB: string;
  readonly q: RoomMessage;
  readonly r: RoomMessage;
}

function seed(base: string, runId: string): Seed {
  const room = path.join(base, 'room');
  const journalA = path.join(base, 'journal-a');
  const journalB = path.join(base, 'journal-b');
  const q = createRoomMessage({
    runId,
    from: 'A',
    to: 'B',
    sessionId: 'sess-a',
    text: `Question ${A_LABEL}`,
    expectsReply: true,
    replyTo: null,
    clientMsgId: 'aq',
    ts: at(1),
  });
  const r = createRoomMessage({
    runId,
    from: 'B',
    to: 'A',
    sessionId: 'sess-b',
    text: `Answer ${A_LABEL} ${B_LABEL}`,
    expectsReply: false,
    replyTo: q.mid,
    clientMsgId: 'br',
    ts: at(4),
  });
  publishMessage(room, q);
  publishMessage(room, r);
  appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a', run_id: runId, mid: q.mid, text_sha256: q.text_sha256, result: 'published' });
  appendEvent(journalB, { ts: at(2), event: 'inbox', profile: 'B', session_id: 'sess-b', run_id: runId, mid: q.mid, text_sha256: q.text_sha256, result: 'delivered' });
  appendEvent(journalB, { ts: at(3), event: 'send', profile: 'B', session_id: 'sess-b', run_id: runId, mid: r.mid, text_sha256: r.text_sha256, result: 'published' });
  appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'sess-a', run_id: runId, mid: r.mid, text_sha256: r.text_sha256, result: 'delivered' });
  return { room, journalA, journalB, q, r };
}

function evidence(seed: Seed, runId: string, finalResult: unknown): Record<string, unknown> {
  return {
    runId,
    aSessionId: 'sess-a',
    bSessionId: 'sess-b',
    aLabelSha256: sha256Hex(A_LABEL),
    bLabelSha256: sha256Hex(B_LABEL),
    since: SINCE,
    aExitCode: 0,
    bExitCode: 0,
    aFinalResult: finalResult,
    questionMid: seed.q.mid,
    answerMid: seed.r.mid,
  };
}

function runCli(seed: Seed, report: string): { status: number | null; stdout: string } {
  const result = spawnSync(
    process.execPath,
    [CLI, '--room', seed.room, '--journal-a', seed.journalA, '--journal-b', seed.journalB, '--report', report],
    { encoding: 'utf8' },
  );
  return { status: result.status, stdout: result.stdout };
}

const VALID_RESULT = {
  questionMid: 'PLACEHOLDER',
  answerMid: 'PLACEHOLDER',
  labelASha256: sha256Hex(A_LABEL),
  labelBSha256: sha256Hex(B_LABEL),
};

function okFinal(seed: Seed): { kind: 'ok'; result: typeof VALID_RESULT } {
  return { kind: 'ok', result: { ...VALID_RESULT, questionMid: seed.q.mid, answerMid: seed.r.mid } };
}

test('verify-dialogue CLI: exit 0 (PASS) on a complete exchange', () => {
  const base = tmpDir('conclave-cli-ok-');
  try {
    const seedData = seed(base, 'run-cli');
    const report = path.join(base, 'evidence.json');
    writeFileSync(report, JSON.stringify(evidence(seedData, 'run-cli', okFinal(seedData))));
    const { status, stdout } = runCli(seedData, report);
    assert.equal(status, 0);
    assert.equal((JSON.parse(stdout) as { status: string }).status, 'PASS');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify-dialogue CLI: exit 1 (FAIL) when the exchange contradicts', () => {
  const base = tmpDir('conclave-cli-fail-');
  try {
    const seedData = seed(base, 'run-cli-bad');
    const report = path.join(base, 'evidence.json');
    writeFileSync(
      report,
      JSON.stringify({ ...evidence(seedData, 'run-cli-bad', okFinal(seedData)), bSessionId: 'WRONG' }),
    );
    const { status, stdout } = runCli(seedData, report);
    assert.equal(status, 1);
    assert.equal((JSON.parse(stdout) as { status: string }).status, 'FAIL');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify-dialogue CLI: exit 3 (INCONCLUSIVE) when A final result is missing', () => {
  const base = tmpDir('conclave-cli-incon-');
  try {
    const seedData = seed(base, 'run-cli-incon');
    const report = path.join(base, 'evidence.json');
    writeFileSync(report, JSON.stringify(evidence(seedData, 'run-cli-incon', null)));
    const { status, stdout } = runCli(seedData, report);
    assert.equal(status, 3);
    assert.equal((JSON.parse(stdout) as { status: string }).status, 'INCONCLUSIVE');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
