/**
 * ARCH-003.2 · verify-dialogue CLI smoke test.
 *
 * Seeds a synthetic room, writes a local expectations file and runs the real
 * compiled CLI, checking exit codes and the JSON verdict. No LLM, no network.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRoomMessage, publishMessage } from '../src/room.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, '..', 'scripts', 'verify-dialogue.js');

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function seed(dir: string, runId: string): { qMid: string; rMid: string } {
  const q = createRoomMessage({
    runId,
    from: 'A',
    to: 'B',
    sessionId: 'sess-a',
    text: 'Question with LBL-A',
    expectsReply: true,
    replyTo: null,
    clientMsgId: 'aq',
    ts: '2026-12-22T10:00:00.000Z',
  });
  const r = createRoomMessage({
    runId,
    from: 'B',
    to: 'A',
    sessionId: 'sess-b',
    text: 'Answer LBL-A and LBL-B',
    expectsReply: false,
    replyTo: q.mid,
    clientMsgId: 'br',
    ts: '2026-12-22T10:00:05.000Z',
  });
  publishMessage(dir, q);
  publishMessage(dir, r);
  return { qMid: q.mid, rMid: r.mid };
}

function runCli(room: string, report: string): { status: number | null; stdout: string } {
  const result = spawnSync(process.execPath, [CLI, '--room', room, '--report', report], {
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout };
}

test('verify-dialogue CLI: exit 0 on a valid exchange', () => {
  const base = tmpDir('conclave-cli-ok-');
  try {
    const room = path.join(base, 'room');
    const { qMid, rMid } = seed(room, 'run-cli');
    const report = path.join(base, 'expectations.json');
    writeFileSync(
      report,
      JSON.stringify({
        runId: 'run-cli',
        aSessionId: 'sess-a',
        bSessionId: 'sess-b',
        aLabel: 'LBL-A',
        bLabel: 'LBL-B',
        questionMid: qMid,
        answerMid: rMid,
        aFinalText: `question_mid=${qMid} answer_mid=${rMid} label_a=LBL-A label_b=LBL-B`,
      }),
    );
    const { status, stdout } = runCli(room, report);
    assert.equal(status, 0);
    assert.equal((JSON.parse(stdout) as { ok: boolean }).ok, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify-dialogue CLI: exit 1 when the exchange does not match', () => {
  const base = tmpDir('conclave-cli-bad-');
  try {
    const room = path.join(base, 'room');
    const { qMid, rMid } = seed(room, 'run-cli-bad');
    const report = path.join(base, 'expectations.json');
    writeFileSync(
      report,
      JSON.stringify({
        runId: 'run-cli-bad',
        aSessionId: 'sess-a',
        bSessionId: 'WRONG',
        aLabel: 'LBL-A',
        bLabel: 'LBL-B',
        questionMid: qMid,
        answerMid: rMid,
      }),
    );
    const { status, stdout } = runCli(room, report);
    assert.equal(status, 1);
    assert.equal((JSON.parse(stdout) as { ok: boolean }).ok, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
