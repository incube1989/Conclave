/**
 * ARCH-003.3 · session-resume unit tests (no child process, no LLM).
 *
 * Cover the external observer and single-activation, the resume verifier's
 * negative matrix (T3/T4/T5/T6), the A2 result classifier, the stream-id
 * reader and the process-lifecycle diagnostics.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { appendEvent, sha256Hex } from '../src/journal.js';
import { ProcessSampler, readProcInfo } from '../src/proc-info.js';
import { createRoomMessage, publishMessage, type RoomMessage } from '../src/room.js';
import {
  activationPath,
  countActivations,
  findAnswer,
  reserveActivation,
  waitForAnswer,
} from '../src/signal.js';
import {
  classifyA2Result,
  extractStreamId,
  parseA2FinalResult,
  verifySessionResume,
  type A2FinalClass,
  type ResumeEvidence,
  type ResumeExpectations,
} from '../src/session-verify.js';

const L1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const L2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const L3 = 'cccccccccccccccccccccccccccccccc';
const SINCE = '2026-12-22T10:00:00.000Z';
const L1_SHA = sha256Hex(L1);
const L2_SHA = sha256Hex(L2);
const L3_SHA = sha256Hex(L3);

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
  readonly activationDir: string;
  readonly q: RoomMessage;
  readonly r: RoomMessage;
}

interface SeedOptions {
  readonly qText?: string;
  readonly rText?: string;
  readonly replyTo?: string | null;
  /** Participant the single activation is bound to ('A' default, null = none). */
  readonly activationProfile?: 'A' | 'B' | null;
}

function seedExchange(base: string, runId: string, opts: SeedOptions = {}): Seed {
  const room = path.join(base, 'room');
  const journalA = path.join(base, 'ja');
  const journalB = path.join(base, 'jb');
  const activationDir = path.join(base, 'act');
  const q = createRoomMessage({
    runId,
    from: 'A',
    to: 'B',
    sessionId: 'sess-a1',
    text: opts.qText ?? `Вопрос с меткой ${L2} о повторной отправке`,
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
    text: opts.rText ?? `Ответ с метками ${L2} и ${L3}`,
    expectsReply: false,
    replyTo: opts.replyTo === undefined ? q.mid : opts.replyTo,
    clientMsgId: 'br',
    ts: at(4),
  });
  publishMessage(room, q);
  publishMessage(room, r);
  appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a1', run_id: runId, mid: q.mid, text_sha256: q.text_sha256, result: 'published' });
  appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'sess-a2', run_id: runId, mid: r.mid, text_sha256: r.text_sha256, result: 'delivered' });
  appendEvent(journalB, { ts: at(2), event: 'inbox', profile: 'B', session_id: 'sess-b', run_id: runId, mid: q.mid, text_sha256: q.text_sha256, result: 'delivered' });
  appendEvent(journalB, { ts: at(3), event: 'send', profile: 'B', session_id: 'sess-b', run_id: runId, mid: r.mid, text_sha256: r.text_sha256, result: 'published' });
  const activationProfile = opts.activationProfile === undefined ? 'A' : opts.activationProfile;
  if (activationProfile !== null) {
    reserveActivation(activationDir, runId, activationProfile, r.mid, process.pid);
  }
  return { room, journalA, journalB, activationDir, q, r };
}

function a2Stdout(seed: Seed, labels: { l1?: string; l2?: string; l3?: string } = {}): string {
  return JSON.stringify({
    question_mid: seed.q.mid,
    answer_mid: seed.r.mid,
    label1: labels.l1 ?? L1,
    label2: labels.l2 ?? L2,
    label3: labels.l3 ?? L3,
    conclusion: 'Повтор безопасен при идемпотентном ключе.',
  });
}

function evidenceFor(seed: Seed, runId: string, overrides: Partial<ResumeExpectations> = {}): ResumeEvidence {
  const expectations: ResumeExpectations = {
    runId,
    externalStreamIdA1: 'stream-1',
    externalStreamIdA2: 'stream-1',
    bSessionId: 'sess-b',
    a2SessionId: 'sess-a2',
    label1Sha256: L1_SHA,
    label2Sha256: L2_SHA,
    label3Sha256: L3_SHA,
    since: SINCE,
    a1ExitCode: 0,
    bExitCode: 0,
    a2ExitCode: 0,
    a2FinalResult: classifyA2Result(a2Stdout(seed)),
    activationCount: 1,
    questionMid: seed.q.mid,
    answerMid: seed.r.mid,
    ...overrides,
  };
  return {
    roomDir: seed.room,
    journalA: seed.journalA,
    journalB: seed.journalB,
    activationDir: seed.activationDir,
    expectations,
  };
}

function okResult(overrides: Partial<{ questionMid: string; answerMid: string; l1: string; l2: string; l3: string; conclusion: string }>): A2FinalClass {
  return {
    kind: 'ok',
    result: {
      questionMid: overrides.questionMid ?? 'm-q',
      answerMid: overrides.answerMid ?? 'm-r',
      label1Sha256: sha256Hex(overrides.l1 ?? L1),
      label2Sha256: sha256Hex(overrides.l2 ?? L2),
      label3Sha256: sha256Hex(overrides.l3 ?? L3),
      conclusion: overrides.conclusion ?? 'ok',
    },
  };
}

// ---------------------------------------------------------------------------
// A2 result classifier and stream-id reader
// ---------------------------------------------------------------------------
test('classifyA2Result: ok / error-after-json / ambiguity / missing', () => {
  const good = JSON.stringify({ question_mid: 'm1', answer_mid: 'm2', label1: L1, label2: L2, label3: L3, conclusion: 'ok' });
  assert.equal(classifyA2Result(good).kind, 'ok');
  assert.equal(classifyA2Result('MCP_UNAVAILABLE').kind, 'error');
  assert.equal(classifyA2Result('TIMEOUT').kind, 'error');
  assert.equal(classifyA2Result(`${good}\nMCP_UNAVAILABLE`).kind, 'error');
  assert.equal(classifyA2Result('nothing').kind, 'missing');
  const two = `${good}\n${JSON.stringify({ question_mid: 'm9', answer_mid: 'm8', label1: L1, label2: L2, label3: L3, conclusion: 'x' })}`;
  assert.equal(classifyA2Result(two).kind, 'ambiguous');
  const parsed = parseA2FinalResult(good);
  assert.equal(parsed?.questionMid, 'm1');
  assert.equal(parsed?.label1Sha256, L1_SHA);
});

test('extractStreamId: unique / ambiguous / none', () => {
  assert.equal(extractStreamId('{"type":"stream","stream_id":"abc"}').id, 'abc');
  assert.equal(extractStreamId('{"session_id":"s1"}').id, 's1');
  const ambiguous = extractStreamId('{"stream_id":"a"}\n{"session_id":"b"}');
  assert.equal(ambiguous.id, null);
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(extractStreamId('no json here').id, null);
  assert.equal(extractStreamId('no json here').ambiguous, false);
});

// ---------------------------------------------------------------------------
// External observer and single activation (T5)
// ---------------------------------------------------------------------------
test('findAnswer: no answer / foreign run / foreign addressee / premature R', () => {
  const base = tmpDir('conclave-find-');
  try {
    const room = path.join(base, 'room');
    const rid = 'run-find';
    const q = createRoomMessage({ runId: rid, from: 'A', to: 'B', sessionId: 'sa', text: `q ${L2}`, expectsReply: true, replyTo: null, clientMsgId: 'aq', ts: at(1) });
    // No answer yet.
    assert.equal(findAnswer(room, rid).answer, null);
    // A "general" record (A -> B, expects_reply=false) is not an answer.
    publishMessage(room, createRoomMessage({ runId: rid, from: 'A', to: 'B', sessionId: 'sa', text: 'general', expectsReply: false, replyTo: null, clientMsgId: 'g', ts: at(2) }));
    assert.equal(findAnswer(room, rid).answer, null);
    // Premature R: an answer without its question.
    publishMessage(room, createRoomMessage({ runId: rid, from: 'B', to: 'A', sessionId: 'sb', text: 'r', expectsReply: false, replyTo: 'm-absent', clientMsgId: 'br', ts: at(3) }));
    assert.equal(findAnswer(room, rid).answer, null);
    // Now the real question; the stray answer still does not link.
    publishMessage(room, q);
    assert.equal(findAnswer(room, rid).answer, null);
    // A foreign run_id is never considered.
    const other = createRoomMessage({ runId: 'other', from: 'B', to: 'A', sessionId: 'sb', text: 'x', expectsReply: false, replyTo: q.mid, clientMsgId: 'br2', ts: at(4) });
    publishMessage(room, other);
    assert.equal(findAnswer(room, rid).answer, null);
    // A correct linked answer is found.
    const good = createRoomMessage({ runId: rid, from: 'B', to: 'A', sessionId: 'sb', text: `r ${L2} ${L3}`, expectsReply: false, replyTo: q.mid, clientMsgId: 'br3', ts: at(5) });
    publishMessage(room, good);
    assert.equal(findAnswer(room, rid).answer?.mid, good.mid);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('reserveActivation: exclusive, one winner per (run, A, R.mid)', () => {
  const base = tmpDir('conclave-act-');
  try {
    const dir = path.join(base, 'act');
    const first = reserveActivation(dir, 'run1', 'A', 'm-r', process.pid);
    assert.equal(first.ok, true);
    const second = reserveActivation(dir, 'run1', 'A', 'm-r', process.pid);
    assert.equal(second.ok, false);
    assert.equal(second.existing?.answer_mid, 'm-r');
    assert.equal(countActivations(dir, 'run1'), 1);
    // A different answer mid is a different activation.
    assert.equal(reserveActivation(dir, 'run1', 'A', 'm-r2', process.pid).ok, true);
    assert.equal(countActivations(dir, 'run1'), 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('waitForAnswer: already-written (race 1) and appears-later (race 2)', async () => {
  const base = tmpDir('conclave-wait-');
  try {
    const room = path.join(base, 'room');
    const rid = 'run-wait';
    const q = createRoomMessage({ runId: rid, from: 'A', to: 'B', sessionId: 'sa', text: `q ${L2}`, expectsReply: true, replyTo: null, clientMsgId: 'aq', ts: at(1) });
    const r = createRoomMessage({ runId: rid, from: 'B', to: 'A', sessionId: 'sb', text: `r ${L2} ${L3}`, expectsReply: false, replyTo: q.mid, clientMsgId: 'br', ts: at(4) });
    publishMessage(room, q);
    publishMessage(room, r);
    // Race 1: answer already present.
    assert.equal((await waitForAnswer(room, rid, { timeoutMs: 0 }))?.mid, r.mid);
    // Timeout: no answer.
    assert.equal(await waitForAnswer(path.join(base, 'empty'), rid, { timeoutMs: 100, pollMs: 20 }), null);
    // Race 2: answer appears after subscription.
    const room2 = path.join(base, 'room2');
    publishMessage(room2, q);
    const pending = waitForAnswer(room2, rid, { timeoutMs: 3000, pollMs: 20 });
    setTimeout(() => publishMessage(room2, r), 80);
    assert.equal((await pending)?.mid, r.mid);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Resume verifier: PASS and the negative matrix
// ---------------------------------------------------------------------------
test('verify: a complete resume exchange is PASS', () => {
  const base = tmpDir('conclave-resume-ok-');
  try {
    const seed = seedExchange(base, 'run-ok');
    const result = verifySessionResume(evidenceFor(seed, 'run-ok'));
    assert.equal(result.status, 'PASS');
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.inconclusive, []);
    assert.equal(result.observed.activation_count, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (T3): new / fork / last stream id mismatch forbids PASS', () => {
  const base = tmpDir('conclave-resume-stream-');
  try {
    const seed = seedExchange(base, 'run-stream');
    const mismatch = verifySessionResume(evidenceFor(seed, 'run-stream', { externalStreamIdA2: 'stream-fork' }));
    assert.equal(mismatch.status, 'FAIL');
    assert.ok(mismatch.reasons.some((r) => r.includes('external stream id differs')));
    // A missing observable id excludes PASS (INCONCLUSIVE, never PASS).
    const missing = verifySessionResume(evidenceFor(seed, 'run-stream', { externalStreamIdA2: '' }));
    assert.notEqual(missing.status, 'PASS');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (T4): label1 leak in Q/R disqualifies; missing memory label fails', () => {
  const base = tmpDir('conclave-resume-leak-');
  try {
    const leak = seedExchange(base, 'run-leak', { qText: `Вопрос ${L2} и утечка ${L1}` });
    const leaked = verifySessionResume(evidenceFor(leak, 'run-leak'));
    assert.equal(leaked.status, 'FAIL');
    assert.ok(leaked.reasons.some((r) => r.includes('question leaks label1')));

    const base2 = tmpDir('conclave-resume-mem-');
    try {
      const seed = seedExchange(base2, 'run-mem');
      // A2 result whose memory label is wrong (a fresh session would not know it).
      const result = verifySessionResume(
        evidenceFor(seed, 'run-mem', { a2FinalResult: okResult({ questionMid: seed.q.mid, answerMid: seed.r.mid, l1: 'deadbeefdeadbeefdeadbeefdeadbeef' }) }),
      );
      assert.equal(result.status, 'FAIL');
      assert.ok(result.reasons.some((r) => r.includes('label1 (memory) mismatch')));
    } finally {
      rmSync(base2, { recursive: true, force: true });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (T4): tampered delivery hash in each direction is FAIL', () => {
  const base = tmpDir('conclave-resume-hash-');
  try {
    const seed = seedExchange(base, 'run-hash');
    // Direction B: tamper B inbox(Q) hash.
    const journalB = path.join(base, 'jb-2');
    appendEvent(journalB, { ts: at(2), event: 'inbox', profile: 'B', session_id: 'sess-b', run_id: 'run-hash', mid: seed.q.mid, text_sha256: '0'.repeat(64), result: 'delivered' });
    appendEvent(journalB, { ts: at(3), event: 'send', profile: 'B', session_id: 'sess-b', run_id: 'run-hash', mid: seed.r.mid, text_sha256: seed.r.text_sha256, result: 'published' });
    const badB = verifySessionResume({ ...evidenceFor(seed, 'run-hash'), journalB });
    assert.equal(badB.status, 'FAIL');
    assert.ok(badB.reasons.some((r) => r.includes('journal B inbox (question): text hash mismatch')));

    // Direction A: tamper A inbox(R) hash.
    const journalA = path.join(base, 'ja-2');
    appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a1', run_id: 'run-hash', mid: seed.q.mid, text_sha256: seed.q.text_sha256, result: 'published' });
    appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'sess-a2', run_id: 'run-hash', mid: seed.r.mid, text_sha256: '0'.repeat(64), result: 'delivered' });
    const badA = verifySessionResume({ ...evidenceFor(seed, 'run-hash'), journalA });
    assert.equal(badA.status, 'FAIL');
    assert.ok(badA.reasons.some((r) => r.includes('journal A inbox (answer): text hash mismatch')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (T4): wrong reply_to, explicit error after JSON, contradiction, missing inbox', () => {
  const base = tmpDir('conclave-resume-bad-');
  try {
    const seed = seedExchange(base, 'run-bad', { replyTo: 'm-foreign' });
    const wrongLink = verifySessionResume(evidenceFor(seed, 'run-bad'));
    assert.equal(wrongLink.status, 'FAIL');
    assert.ok(wrongLink.reasons.some((r) => r.includes('reply_to does not equal question.mid')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }

  const base2 = tmpDir('conclave-resume-err-');
  try {
    const seed = seedExchange(base2, 'run-err');
    const errorAfterJson = verifySessionResume(
      evidenceFor(seed, 'run-err', { a2FinalResult: classifyA2Result(`${a2Stdout(seed)}\nMCP_UNAVAILABLE`) }),
    );
    assert.equal(errorAfterJson.status, 'FAIL');
    assert.ok(errorAfterJson.reasons.some((r) => r.includes('explicit final error')));

    // Contradictory final result (mids do not match the room) is FAIL.
    const contradiction = verifySessionResume(
      evidenceFor(seed, 'run-err', { a2FinalResult: okResult({ questionMid: 'm-wrong', answerMid: seed.r.mid }) }),
    );
    assert.equal(contradiction.status, 'FAIL');

    // Missing A2 inbox event (A only sent the question) is FAIL.
    const journalA = path.join(base2, 'ja-no-inbox');
    appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a1', run_id: 'run-err', mid: seed.q.mid, text_sha256: seed.q.text_sha256, result: 'published' });
    const noInbox = verifySessionResume({ ...evidenceFor(seed, 'run-err'), journalA });
    assert.equal(noInbox.status, 'FAIL');
    assert.ok(noInbox.reasons.some((r) => r.includes('journal A inbox (answer): no journal evidence')));
  } finally {
    rmSync(base2, { recursive: true, force: true });
  }
});

test('verify (T5/T6): activation count and binding, exits, budget, aborted', () => {
  // Wrong binding: the only activation is bound to participant B.
  const baseBind = tmpDir('conclave-resume-bind-');
  try {
    const seedB = seedExchange(baseBind, 'run-bind', { activationProfile: 'B' });
    const wrongProfile = verifySessionResume(evidenceFor(seedB, 'run-bind'));
    assert.equal(wrongProfile.status, 'FAIL');
    assert.ok(wrongProfile.reasons.some((r) => r.includes('wrong participant pid')));
  } finally {
    rmSync(baseBind, { recursive: true, force: true });
  }

  // Zero activations.
  const baseZero = tmpDir('conclave-resume-zero-');
  try {
    const seed0 = seedExchange(baseZero, 'run-zero', { activationProfile: null });
    const empty = verifySessionResume(evidenceFor(seed0, 'run-zero'));
    assert.equal(empty.status, 'FAIL');
    assert.ok(empty.reasons.some((r) => r.includes('expected exactly 1 activation')));
  } finally {
    rmSync(baseZero, { recursive: true, force: true });
  }

  // Two activations for one run.
  const baseTwo = tmpDir('conclave-resume-two-');
  try {
    const seed2 = seedExchange(baseTwo, 'run-two');
    reserveActivation(seed2.activationDir, 'run-two', 'A', 'm-other', process.pid);
    const two = verifySessionResume(evidenceFor(seed2, 'run-two'));
    assert.equal(two.status, 'FAIL');
    assert.ok(two.reasons.some((r) => r.includes('expected exactly 1 activation')));
  } finally {
    rmSync(baseTwo, { recursive: true, force: true });
  }

  // Non-zero exit, budget exceeded, aborted.
  const baseExit = tmpDir('conclave-resume-exit-');
  try {
    const s3 = seedExchange(baseExit, 'run-exit');
    assert.equal(verifySessionResume(evidenceFor(s3, 'run-exit', { a2ExitCode: 3 })).status, 'FAIL');
    assert.equal(verifySessionResume(evidenceFor(s3, 'run-exit', { budgetExceeded: true })).status, 'FAIL');
    const aborted = verifySessionResume(evidenceFor(s3, 'run-exit', { aborted: 'no linked answer observed' }));
    assert.equal(aborted.status, 'INCONCLUSIVE');
  } finally {
    rmSync(baseExit, { recursive: true, force: true });
  }
});

test('verify: missing journal / since / final result are INCONCLUSIVE', () => {
  const base = tmpDir('conclave-resume-inconclusive-');
  try {
    const seed = seedExchange(base, 'run-inc');
    const noJournal = verifySessionResume({ ...evidenceFor(seed, 'run-inc'), journalB: path.join(base, 'absent') });
    assert.equal(noJournal.status, 'INCONCLUSIVE');

    const exp = evidenceFor(seed, 'run-inc').expectations as ResumeExpectations;
    const { since: _omit, ...withoutSince } = exp;
    assert.equal(verifySessionResume({ ...evidenceFor(seed, 'run-inc'), expectations: withoutSince }).status, 'INCONCLUSIVE');

    assert.equal(
      verifySessionResume(evidenceFor(seed, 'run-inc', { a2FinalResult: null })).status,
      'INCONCLUSIVE',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Process lifecycle diagnostics
// ---------------------------------------------------------------------------
test('proc-info: reads own pid and records a lifecycle', () => {
  const info = readProcInfo(process.pid);
  assert.ok(info !== null);
  assert.equal(info?.pid, process.pid);
  assert.ok((info?.rssBytes ?? -1) >= 0);
  assert.equal(readProcInfo(999_999_999), null);

  const sampler = new ProcessSampler({ label: 'self', kind: 'client', pid: process.pid, intervalMs: 0 });
  const finished = sampler.finish(0, null);
  assert.equal(finished.pid, process.pid);
  assert.equal(finished.exit_code, 0);
  assert.ok(finished.samples >= 1);
  assert.ok((finished.lifetime_ms ?? -1) >= 0);
});

test('activationPath: deterministic file name per (run, profile, mid)', () => {
  const dir = '/tmp/act';
  assert.equal(activationPath(dir, 'r1', 'A', 'm1'), path.join(dir, 'r1.A.m1.json'));
  assert.notEqual(activationPath(dir, 'r1', 'A', 'm1'), activationPath(dir, 'r1', 'B', 'm1'));
});
