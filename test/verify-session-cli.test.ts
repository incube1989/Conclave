/**
 * ARCH-003.3 · verify-session CLI smoke test.
 *
 * Seeds a synthetic room + journals + one activation, writes an evidence file
 * and runs the real compiled CLI, checking the PASS/FAIL/INCONCLUSIVE exit codes.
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
import { reserveActivation } from '../src/signal.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'scripts', 'verify-session.js');

const L1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const L2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const L3 = 'cccccccccccccccccccccccccccccccc';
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
  readonly activations: string;
  readonly q: RoomMessage;
  readonly r: RoomMessage;
}

function seed(base: string, runId: string): Seed {
  const room = path.join(base, 'room');
  const journalA = path.join(base, 'journal-a');
  const journalB = path.join(base, 'journal-b');
  const activations = path.join(base, 'activations');
  const q = createRoomMessage({
    runId,
    from: 'A',
    to: 'B',
    sessionId: 'sess-a1',
    text: `Question ${L2}`,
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
    text: `Answer ${L2} ${L3}`,
    expectsReply: false,
    replyTo: q.mid,
    clientMsgId: 'br',
    ts: at(4),
  });
  publishMessage(room, q);
  publishMessage(room, r);
  appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a1', run_id: runId, mid: q.mid, text_sha256: q.text_sha256, result: 'published' });
  appendEvent(journalB, { ts: at(2), event: 'inbox', profile: 'B', session_id: 'sess-b', run_id: runId, mid: q.mid, text_sha256: q.text_sha256, result: 'delivered' });
  appendEvent(journalB, { ts: at(3), event: 'send', profile: 'B', session_id: 'sess-b', run_id: runId, mid: r.mid, text_sha256: r.text_sha256, result: 'published' });
  appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'sess-a2', run_id: runId, mid: r.mid, text_sha256: r.text_sha256, result: 'delivered' });
  reserveActivation(activations, runId, 'A', r.mid, process.pid);
  return { room, journalA, journalB, activations, q, r };
}

function okFinal(seedData: Seed): unknown {
  return {
    kind: 'ok',
    result: {
      questionMid: seedData.q.mid,
      answerMid: seedData.r.mid,
      label1Sha256: sha256Hex(L1),
      label2Sha256: sha256Hex(L2),
      label3Sha256: sha256Hex(L3),
      conclusion: 'resend is safe',
    },
  };
}

function evidence(seedData: Seed, runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId,
    externalStreamIdA1Sha256: sha256Hex('stream-1'),
    externalStreamIdA2Sha256: sha256Hex('stream-1'),
    externalStreamIdBSha256: sha256Hex('stream-b'),
    bSessionIdSha256: sha256Hex('sess-b'),
    a2SessionIdSha256: sha256Hex('sess-a2'),
    label1Sha256: sha256Hex(L1),
    label2Sha256: sha256Hex(L2),
    label3Sha256: sha256Hex(L3),
    since: SINCE,
    a1ExitCode: 0,
    bExitCode: 0,
    a2ExitCode: 0,
    a2FinalResult: okFinal(seedData),
    activationCount: 1,
    questionMid: seedData.q.mid,
    answerMid: seedData.r.mid,
    ...overrides,
  };
}

function runCli(seedData: Seed, report: string): { status: number | null; stdout: string } {
  const result = spawnSync(
    process.execPath,
    [
      CLI,
      '--room', seedData.room,
      '--journal-a', seedData.journalA,
      '--journal-b', seedData.journalB,
      '--activations', seedData.activations,
      '--report', report,
    ],
    { encoding: 'utf8' },
  );
  return { status: result.status, stdout: result.stdout };
}

test('verify-session CLI: exit 0 (PASS) on a complete resume', () => {
  const base = tmpDir('conclave-session-cli-ok-');
  try {
    const seedData = seed(base, 'run-cli');
    const report = path.join(base, 'evidence.json');
    writeFileSync(report, JSON.stringify(evidence(seedData, 'run-cli')));
    const { status, stdout } = runCli(seedData, report);
    assert.equal(status, 0, stdout);
    assert.equal((JSON.parse(stdout) as { status: string }).status, 'PASS');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify-session CLI: exit 1 (FAIL) on a stream-id mismatch', () => {
  const base = tmpDir('conclave-session-cli-fail-');
  try {
    const seedData = seed(base, 'run-cli-bad');
    const report = path.join(base, 'evidence.json');
    writeFileSync(report, JSON.stringify(evidence(seedData, 'run-cli-bad', { externalStreamIdA2Sha256: sha256Hex('stream-new') })));
    const { status, stdout } = runCli(seedData, report);
    assert.equal(status, 1);
    assert.equal((JSON.parse(stdout) as { status: string }).status, 'FAIL');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify-session CLI: exit 3 (INCONCLUSIVE) when the A2 result is missing', () => {
  const base = tmpDir('conclave-session-cli-incon-');
  try {
    const seedData = seed(base, 'run-cli-incon');
    const report = path.join(base, 'evidence.json');
    writeFileSync(report, JSON.stringify(evidence(seedData, 'run-cli-incon', { a2FinalResult: null })));
    const { status, stdout } = runCli(seedData, report);
    assert.equal(status, 3);
    assert.equal((JSON.parse(stdout) as { status: string }).status, 'INCONCLUSIVE');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
