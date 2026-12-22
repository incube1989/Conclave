/**
 * ARCH-003.2 · dialogue unit tests (no child process, no LLM).
 *
 * Cover room transport (incl. slot claims and the no-hard-link fallback),
 * evidence-based exchange verification and the handler's validation rules.
 */
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  createDialogueContext,
  createDialogueHandler,
  MAX_TEXT_LENGTH,
  MAX_WAIT_MS,
  type DialogueContext,
} from '../src/dialogue.js';
import {
  classifyFinalResult,
  parseFinalResult,
  verifyDialogueExchange,
  type DialogueEvidence,
  type DialogueExpectations,
} from '../src/dialogue-verify.js';
import { appendEvent, sha256Hex } from '../src/journal.js';
import {
  claimSlot,
  createRoomMessage,
  deriveMid,
  listMessages,
  parseMessage,
  publishMessage,
  readMessage,
  sameRequestContent,
  scrubRoomSecret,
  type RoomMessage,
} from '../src/room.js';
import type { RpcResponse } from '../src/rpc.js';

const A_LABEL = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const B_LABEL = 'f0e1d2c3b4a5968778695a4b3c2d1e0f';
const A_LABEL_SHA = sha256Hex(A_LABEL);
const B_LABEL_SHA = sha256Hex(B_LABEL);
const SINCE = '2026-12-22T10:00:00.000Z';

function at(second: number): string {
  return `2026-12-22T10:00:${String(second).padStart(2, '0')}.000Z`;
}

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeCtx(
  profile: 'A' | 'B',
  runId: string,
  roomDir: string,
  journalDir: string,
): DialogueContext {
  const controller = new AbortController();
  return createDialogueContext(
    {
      profile,
      runId,
      roomDir,
      journalDir,
      sessionId: profile === 'A' ? 'sess-a' : 'sess-b',
      now: () => new Date(),
      sleep: async () => {},
    },
    controller.signal,
  );
}

async function callTool(ctx: DialogueContext, name: string, args: unknown): Promise<RpcResponse> {
  const handle = createDialogueHandler(ctx);
  const response = await handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  assert.ok(response !== null);
  return response;
}

function structured(response: RpcResponse): Record<string, unknown> {
  const result = (response as { result?: { structuredContent?: Record<string, unknown> } }).result;
  return result?.structuredContent ?? {};
}

function errorOf(response: RpcResponse): { code: number; message: string } | null {
  return (response as { error?: { code: number; message: string } }).error ?? null;
}

// ---------------------------------------------------------------------------
// Room transport
// ---------------------------------------------------------------------------
test('room: deriveMid is deterministic and client_msg_id scoped', () => {
  assert.equal(deriveMid('run1', 'A', 'k1'), deriveMid('run1', 'A', 'k1'));
  assert.notEqual(deriveMid('run1', 'A', 'k1'), deriveMid('run1', 'B', 'k1'));
  assert.notEqual(deriveMid('run1', 'A', 'k1'), deriveMid('run2', 'A', 'k1'));
  assert.notEqual(deriveMid('run1', 'A', 'k1'), deriveMid('run1', 'A', 'k2'));
  assert.match(deriveMid('run1', 'A', 'k1'), /^m[0-9a-f]{24}$/);
});

test('room: createRoomMessage stamps mid, hash and session', () => {
  const msg = createRoomMessage({
    runId: 'run1',
    from: 'A',
    to: 'B',
    sessionId: 'sess-a',
    text: 'hello',
    expectsReply: true,
    replyTo: null,
    clientMsgId: 'k1',
    ts: at(1),
  });
  assert.equal(msg.mid, deriveMid('run1', 'A', 'k1'));
  assert.equal(msg.text_sha256, sha256Hex('hello'));
  assert.equal(msg.session_id, 'sess-a');
});

test('room: publishMessage is idempotent and never overwrites', () => {
  const dir = tmpDir('conclave-room-');
  try {
    const msg = createRoomMessage({
      runId: 'run1',
      from: 'A',
      to: 'B',
      sessionId: 'sess-a',
      text: 'q',
      expectsReply: true,
      replyTo: null,
      clientMsgId: 'k1',
      ts: at(1),
    });
    assert.equal(publishMessage(dir, msg).status, 'published');
    assert.equal(publishMessage(dir, msg).status, 'exists');
    assert.equal(listMessages(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room: forceNoHardLink publishes the full file (never partial)', () => {
  const dir = tmpDir('conclave-room-nolink-');
  try {
    const msg = createRoomMessage({
      runId: 'r',
      from: 'A',
      to: 'B',
      sessionId: 's',
      text: 'x'.repeat(4096),
      expectsReply: true,
      replyTo: null,
      clientMsgId: 'k',
      ts: at(1),
    });
    const outcome = publishMessage(dir, msg, { forceNoHardLink: true });
    assert.equal(outcome.status, 'published');
    // The file must parse fully (hash matches) — no partial content.
    assert.equal(readMessage(dir, msg.mid)?.text.length, 4096);
    // A repeat is still idempotent.
    assert.equal(publishMessage(dir, msg, { forceNoHardLink: true }).status, 'exists');
    assert.equal(listMessages(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room: claimSlot is exclusive (first wins, second sees owner mid)', () => {
  const dir = tmpDir('conclave-slot-');
  try {
    const first = claimSlot(dir, 'run1', 'question', 'm-aaa');
    assert.equal(first.ok, true);
    const second = claimSlot(dir, 'run1', 'question', 'm-bbb');
    assert.equal(second.ok, false);
    assert.equal(second.ownerMid, 'm-aaa');
    // A different kind is a different slot.
    assert.equal(claimSlot(dir, 'run1', 'answer', 'm-ccc').ok, true);
    // A different run is a different slot.
    assert.equal(claimSlot(dir, 'run2', 'question', 'm-ddd').ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room: sameRequestContent ignores ts but catches text changes', () => {
  const base: RoomMessage = createRoomMessage({
    runId: 'r',
    from: 'A',
    to: 'B',
    sessionId: 's',
    text: 'x',
    expectsReply: true,
    replyTo: null,
    clientMsgId: 'k',
    ts: at(1),
  });
  assert.equal(sameRequestContent(base, { ...base, ts: at(9) }), true);
  assert.equal(
    sameRequestContent(base, { ...base, text: 'y', text_sha256: sha256Hex('y') }),
    false,
  );
});

test('room: parseMessage rejects a text hash mismatch', () => {
  const msg = createRoomMessage({
    runId: 'r',
    from: 'A',
    to: 'B',
    sessionId: 's',
    text: 'q',
    expectsReply: true,
    replyTo: null,
    clientMsgId: 'k',
    ts: at(1),
  });
  assert.equal(parseMessage(JSON.stringify({ ...msg, text: 'tampered' })), null);
});

test('room: listMessages is oldest-first and ignores temp/claim files', () => {
  const dir = tmpDir('conclave-room-list-');
  try {
    writeFileSync(path.join(dir, '.tmp-ignored'), '{}');
    writeFileSync(path.join(dir, 'notes.txt'), 'x');
    claimSlot(dir, 'r', 'question', 'm0');
    publishMessage(dir, createRoomMessage({ runId: 'r', from: 'A', to: 'B', sessionId: 's', text: 'first', expectsReply: true, replyTo: null, clientMsgId: 'k1', ts: at(1) }));
    publishMessage(dir, createRoomMessage({ runId: 'r', from: 'B', to: 'A', sessionId: 's2', text: 'second', expectsReply: false, replyTo: 'm0', clientMsgId: 'k2', ts: at(2) }));
    const msgs = listMessages(dir);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0]?.text, 'first');
    assert.equal(msgs[1]?.text, 'second');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room: scrubRoomSecret removes a leaked secret and flags a failed cleanup (R4.2/R4.3)', () => {
  const base = tmpDir('conclave-scrub-');
  const room = path.join(base, 'room');
  mkdirSync(room, { recursive: true });
  const secret = 'deadbeefdeadbeefdeadbeefdeadbeef';
  try {
    // Absent secret: nothing to do.
    writeFileSync(path.join(room, 'plain.json'), JSON.stringify({ text: 'no secret here' }), 'utf8');
    assert.deepEqual(scrubRoomSecret(room, secret), { leaked: false, residual: false });
    // Present secret (with a prefix boundary): the whole file is removed.
    const leakFile = path.join(room, 'leak.json');
    writeFileSync(leakFile, JSON.stringify({ text: `ID-${secret}` }), 'utf8');
    assert.deepEqual(scrubRoomSecret(room, secret), { leaked: true, residual: false });
    assert.ok(!existsSync(leakFile), 'the leaking file is removed');
    assert.ok(existsSync(path.join(room, 'plain.json')), 'unrelated files are kept');
    // Present secret that CANNOT be removed: a failed cleanup is never success.
    const stuckFile = path.join(room, 'stuck.json');
    writeFileSync(stuckFile, JSON.stringify({ text: secret }), 'utf8');
    chmodSync(room, 0o555); // read+execute only: unlinking fails
    try {
      assert.deepEqual(scrubRoomSecret(room, secret), { leaked: true, residual: true });
    } finally {
      chmodSync(room, 0o755);
    }
    assert.ok(existsSync(stuckFile), 'the unremovable file is left in place, never reported as cleaned');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Dialogue handler validation
// ---------------------------------------------------------------------------
test('handler: brief returns own profile, role, session, run and participants', async () => {
  const room = tmpDir('conclave-h-brief-');
  const journal = tmpDir('conclave-h-brief-j-');
  try {
    const ctx = makeCtx('A', 'run-x', room, journal);
    const payload = structured(await callTool(ctx, 'brief', {}));
    assert.equal(payload.pid, 'A');
    assert.equal(payload.role, 'Developer');
    assert.equal(payload.session_id, 'sess-a');
    assert.equal(payload.run_id, 'run-x');
    assert.equal(payload.workspace, 'lab');
    assert.equal(payload.channel, 'general');
    assert.equal((payload.participants as unknown[]).length, 2);
    assert.equal(errorOf(await callTool(ctx, 'brief', { pid: 'B' }))?.code, -32602);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: unknown tool is rejected', async () => {
  const room = tmpDir('conclave-h-unknown-');
  const journal = tmpDir('conclave-h-unknown-j-');
  try {
    const ctx = makeCtx('A', 'run-x', room, journal);
    assert.equal(errorOf(await callTool(ctx, 'nope', {}))?.code, -32602);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: send rejects unknown fields, self/wrong addressee and bad direction', async () => {
  const room = tmpDir('conclave-h-send-');
  const journal = tmpDir('conclave-h-send-j-');
  try {
    const a = makeCtx('A', 'run-send', room, journal);
    assert.equal(
      errorOf(await callTool(a, 'send', { to: 'B', text: 'x', expects_reply: true, client_msg_id: 'k', pid: 'B' }))?.code,
      -32602,
    );
    assert.equal(errorOf(await callTool(a, 'send', { to: 'A', text: 'x', expects_reply: true, client_msg_id: 'k' }))?.code, -32602);
    assert.equal(errorOf(await callTool(a, 'send', { to: 'C', text: 'x', expects_reply: true, client_msg_id: 'k' }))?.code, -32602);
    assert.equal(errorOf(await callTool(a, 'send', { to: 'B', text: 'x', expects_reply: false, client_msg_id: 'k' }))?.code, -32602);
    assert.equal(
      errorOf(await callTool(a, 'send', { to: 'B', text: 'x', expects_reply: true, client_msg_id: 'k', reply_to: 'm0' }))?.code,
      -32602,
    );
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: send rejects empty/oversized text and missing client_msg_id', async () => {
  const room = tmpDir('conclave-h-send2-');
  const journal = tmpDir('conclave-h-send2-j-');
  try {
    const a = makeCtx('A', 'run-send2', room, journal);
    assert.equal(errorOf(await callTool(a, 'send', { to: 'B', text: '   ', expects_reply: true, client_msg_id: 'k' }))?.code, -32602);
    assert.equal(
      errorOf(await callTool(a, 'send', { to: 'B', text: 'x'.repeat(MAX_TEXT_LENGTH + 1), expects_reply: true, client_msg_id: 'k' }))?.code,
      -32602,
    );
    assert.equal(errorOf(await callTool(a, 'send', { to: 'B', text: 'x', expects_reply: true, client_msg_id: '  ' }))?.code, -32602);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: answer requires reply_to and a valid question; one answer per run', async () => {
  const room = tmpDir('conclave-h-ans-');
  const journal = tmpDir('conclave-h-ans-j-');
  try {
    const a = makeCtx('A', 'run-ans', room, journal);
    const b = makeCtx('B', 'run-ans', room, journal);
    assert.equal(errorOf(await callTool(b, 'send', { to: 'A', text: 'r', expects_reply: false, client_msg_id: 'br' }))?.code, -32602);
    assert.equal(
      errorOf(await callTool(b, 'send', { to: 'A', text: 'r', expects_reply: false, client_msg_id: 'br', reply_to: 'm-x' }))?.code,
      -32602,
    );
    const q = structured(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'aq' }));
    const qMid = q.mid as string;
    assert.equal(errorOf(await callTool(b, 'send', { to: 'A', text: 'r', expects_reply: false, client_msg_id: 'br', reply_to: qMid })), null);
    assert.equal(
      errorOf(await callTool(b, 'send', { to: 'A', text: 'r2', expects_reply: false, client_msg_id: 'br2', reply_to: qMid }))?.code,
      -32602,
    );
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: one question per run; repeat idempotent; conflict and second key rejected', async () => {
  const room = tmpDir('conclave-h-one-');
  const journal = tmpDir('conclave-h-one-j-');
  try {
    const a = makeCtx('A', 'run-one', room, journal);
    const first = structured(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'k' }));
    const repeat = structured(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'k' }));
    assert.equal(repeat.mid, first.mid);
    assert.equal(repeat.idempotent, true);
    assert.equal(errorOf(await callTool(a, 'send', { to: 'B', text: 'different', expects_reply: true, client_msg_id: 'k' }))?.code, -32602);
    // A second question with a DIFFERENT key is rejected even via a slot claim.
    assert.equal(errorOf(await callTool(a, 'send', { to: 'B', text: 'q2', expects_reply: true, client_msg_id: 'k2' }))?.code, -32602);
    assert.equal(listMessages(room).length, 1);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: inbox empty -> timeout; wait_ms range enforced', async () => {
  const room = tmpDir('conclave-h-inbox-');
  const journal = tmpDir('conclave-h-inbox-j-');
  try {
    const b = makeCtx('B', 'run-inbox', room, journal);
    assert.equal(structured(await callTool(b, 'inbox', { wait_ms: 0 })).status, 'timeout');
    assert.equal(errorOf(await callTool(b, 'inbox', { wait_ms: MAX_WAIT_MS + 1 }))?.code, -32602);
    assert.equal(errorOf(await callTool(b, 'inbox', { wait_ms: -1 }))?.code, -32602);
    assert.equal(errorOf(await callTool(b, 'inbox', { wait_ms: 0, foo: 1 }))?.code, -32602);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Evidence-based verification
// ---------------------------------------------------------------------------
interface Seed {
  readonly room: string;
  readonly journalA: string;
  readonly journalB: string;
  readonly q: RoomMessage;
  readonly r: RoomMessage;
}

function seedExchange(base: string, runId: string): Seed {
  const room = path.join(base, 'room');
  const journalA = path.join(base, 'journal-a');
  const journalB = path.join(base, 'journal-b');
  const q = createRoomMessage({
    runId,
    from: 'A',
    to: 'B',
    sessionId: 'sess-a',
    text: `Question with label ${A_LABEL} about resend safety`,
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
    text: `Answer ${A_LABEL} and ${B_LABEL}`,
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

function evidenceFor(seed: Seed, runId: string, overrides: Partial<DialogueExpectations> = {}): DialogueEvidence {
  const expectations: DialogueExpectations = {
    runId,
    aSessionId: 'sess-a',
    bSessionId: 'sess-b',
    aLabelSha256: A_LABEL_SHA,
    bLabelSha256: B_LABEL_SHA,
    since: SINCE,
    aExitCode: 0,
    bExitCode: 0,
    aFinalResult: {
      kind: 'ok',
      result: {
        questionMid: seed.q.mid,
        answerMid: seed.r.mid,
        labelASha256: A_LABEL_SHA,
        labelBSha256: B_LABEL_SHA,
      },
    },
    questionMid: seed.q.mid,
    answerMid: seed.r.mid,
    ...overrides,
  };
  return { roomDir: seed.room, journalA: seed.journalA, journalB: seed.journalB, expectations };
}

test('verify: a complete exchange is PASS', () => {
  const base = tmpDir('conclave-verify-ok-');
  try {
    const seed = seedExchange(base, 'run-v');
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-v'));
    assert.equal(result.status, 'PASS');
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.inconclusive, []);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: tampered text (hash mismatch) is FAIL', () => {
  const base = tmpDir('conclave-verify-tamper-');
  try {
    const seed = seedExchange(base, 'run-vt');
    const file = path.join(seed.room, `${seed.r.mid}.json`);
    const original = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...original, text: 'rewritten' }));
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-vt'));
    assert.equal(result.status, 'FAIL');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: wrong session id is FAIL', () => {
  const base = tmpDir('conclave-verify-profile-');
  try {
    const seed = seedExchange(base, 'run-vp');
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-vp', { bSessionId: 'sess-a' }));
    assert.equal(result.status, 'FAIL');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: missing journal file is INCONCLUSIVE', () => {
  const base = tmpDir('conclave-verify-nojournal-');
  try {
    const seed = seedExchange(base, 'run-vn');
    const evidence = evidenceFor(seed, 'run-vn');
    const result = verifyDialogueExchange({
      ...evidence,
      journalA: path.join(base, 'absent-a'),
    });
    assert.equal(result.status, 'INCONCLUSIVE');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: journal without the send event is FAIL', () => {
  const base = tmpDir('conclave-verify-noevent-');
  try {
    const seed = seedExchange(base, 'run-ne');
    // Point journal A at a dir whose journal exists but lacks the send event.
    const emptyA = path.join(base, 'empty-a');
    appendEvent(emptyA, { ts: at(1), event: 'inbox', profile: 'A', session_id: 'sess-a', run_id: 'run-ne', mid: 'm-none', result: 'delivered' });
    const result = verifyDialogueExchange({ ...evidenceFor(seed, 'run-ne'), journalA: emptyA });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.reasons.some((r) => r.includes('journal A send (question): no journal evidence')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: out-of-order journal is FAIL', () => {
  const base = tmpDir('conclave-verify-order-');
  try {
    const seed = seedExchange(base, 'run-vo');
    // Rewrite journal B with the answer sent BEFORE the question was received.
    const journalB = path.join(base, 'journal-b-2');
    appendEvent(journalB, { ts: at(2), event: 'send', profile: 'B', session_id: 'sess-b', run_id: 'run-vo', mid: seed.r.mid, text_sha256: seed.r.text_sha256, result: 'published' });
    appendEvent(journalB, { ts: at(3), event: 'inbox', profile: 'B', session_id: 'sess-b', run_id: 'run-vo', mid: seed.q.mid, text_sha256: seed.q.text_sha256, result: 'delivered' });
    const result = verifyDialogueExchange({ ...evidenceFor(seed, 'run-vo'), journalB });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.reasons.some((r) => r.includes('answered before receiving')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: unparsed final result is INCONCLUSIVE', () => {
  const base = tmpDir('conclave-verify-final-');
  try {
    const seed = seedExchange(base, 'run-vf');
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-vf', { aFinalResult: null }));
    assert.equal(result.status, 'INCONCLUSIVE');
    assert.ok(result.inconclusive.some((r) => r.includes('final structured result')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: non-zero exit code is FAIL', () => {
  const base = tmpDir('conclave-verify-exit-');
  try {
    const seed = seedExchange(base, 'run-ve');
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-ve', { aExitCode: 1 }));
    assert.equal(result.status, 'FAIL');
    assert.ok(result.reasons.some((r) => r.includes('exited with code')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: missing since marker is INCONCLUSIVE', () => {
  const base = tmpDir('conclave-verify-since-');
  try {
    const seed = seedExchange(base, 'run-vs');
    const exp = evidenceFor(seed, 'run-vs').expectations as DialogueExpectations;
    const { since: _omit, ...rest } = exp;
    const result = verifyDialogueExchange({ ...evidenceFor(seed, 'run-vs'), expectations: rest });
    assert.equal(result.status, 'INCONCLUSIVE');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify: duplicate answer is FAIL', () => {
  const base = tmpDir('conclave-verify-dup-');
  try {
    const seed = seedExchange(base, 'run-vd');
    publishMessage(
      seed.room,
      createRoomMessage({ runId: 'run-vd', from: 'B', to: 'A', sessionId: 'sess-b', text: 'again', expectsReply: false, replyTo: seed.q.mid, clientMsgId: 'br2', ts: at(5) }),
    );
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-vd'));
    assert.equal(result.status, 'FAIL');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (R1.1): explicit final error excludes PASS', () => {
  const base = tmpDir('conclave-verify-r11-');
  try {
    const seed = seedExchange(base, 'run-r11');
    for (const markers of [['MCP_UNAVAILABLE'], ['TIMEOUT']] as const) {
      const result = verifyDialogueExchange(
        evidenceFor(seed, 'run-r11', { aFinalResult: { kind: 'error', markers: [...markers] } }),
      );
      assert.equal(result.status, 'FAIL');
      assert.ok(result.reasons.some((r) => r.includes('explicit final error')));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (R1.1): ambiguous final result is INCONCLUSIVE', () => {
  const base = tmpDir('conclave-verify-r11b-');
  try {
    const seed = seedExchange(base, 'run-r11b');
    const result = verifyDialogueExchange(
      evidenceFor(seed, 'run-r11b', { aFinalResult: { kind: 'ambiguous', reason: 'multiple distinct structured results' } }),
    );
    assert.equal(result.status, 'INCONCLUSIVE');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('classifyFinalResult (R1.1): markers, contradiction, ambiguity, service output', () => {
  const good =
    `{"question_mid":"m1","answer_mid":"m2","label_a":"${A_LABEL}","label_b":"${B_LABEL}"}`;
  assert.equal(classifyFinalResult('MCP_UNAVAILABLE').kind, 'error');
  assert.equal(classifyFinalResult('TIMEOUT').kind, 'error');
  assert.equal(classifyFinalResult(`${good}\nMCP_UNAVAILABLE`).kind, 'error');
  assert.equal(classifyFinalResult(`${good}\nusage: tokens 12, session ended`).kind, 'ok');
  assert.equal(classifyFinalResult('nothing here').kind, 'missing');
  const two = `${good}\n{"question_mid":"m9","answer_mid":"m8","label_a":"${A_LABEL}","label_b":"${B_LABEL}"}`;
  assert.equal(classifyFinalResult(two).kind, 'ambiguous');
});

test('verify (R1.2): tampered inbox text hash is FAIL', () => {
  const base = tmpDir('conclave-verify-r12-');
  try {
    const seed = seedExchange(base, 'run-r12');
    const journalA = path.join(base, 'journal-a-2');
    appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a', run_id: 'run-r12', mid: seed.q.mid, text_sha256: seed.q.text_sha256, result: 'published' });
    appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'sess-a', run_id: 'run-r12', mid: seed.r.mid, text_sha256: '0'.repeat(64), result: 'delivered' });
    const result = verifyDialogueExchange({ ...evidenceFor(seed, 'run-r12'), journalA });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.reasons.some((r) => r.includes('journal A inbox (answer): text hash mismatch')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (R1.2): missing text hash in journal is INCONCLUSIVE', () => {
  const base = tmpDir('conclave-verify-r12b-');
  try {
    const seed = seedExchange(base, 'run-r12b');
    const journalA = path.join(base, 'journal-a-3');
    appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'sess-a', run_id: 'run-r12b', mid: seed.q.mid, result: 'published' });
    appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'sess-a', run_id: 'run-r12b', mid: seed.r.mid, result: 'delivered' });
    const result = verifyDialogueExchange({ ...evidenceFor(seed, 'run-r12b'), journalA });
    assert.equal(result.status, 'INCONCLUSIVE');
    assert.ok(result.inconclusive.some((r) => r.includes('text hash missing')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (R1.2): journal session differing from the room is FAIL', () => {
  const base = tmpDir('conclave-verify-sess-');
  try {
    const seed = seedExchange(base, 'run-sess');
    const journalA = path.join(base, 'journal-a-4');
    appendEvent(journalA, { ts: at(1), event: 'send', profile: 'A', session_id: 'OTHER', run_id: 'run-sess', mid: seed.q.mid, text_sha256: seed.q.text_sha256, result: 'published' });
    appendEvent(journalA, { ts: at(4), event: 'inbox', profile: 'A', session_id: 'OTHER', run_id: 'run-sess', mid: seed.r.mid, text_sha256: seed.r.text_sha256, result: 'delivered' });
    const result = verifyDialogueExchange({ ...evidenceFor(seed, 'run-sess'), journalA });
    assert.equal(result.status, 'FAIL');
    assert.ok(result.reasons.some((r) => r.includes('journal A session id does not match')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('verify (R2.1): budgetExceeded forces FAIL and cannot be reverted', () => {
  const base = tmpDir('conclave-verify-budget-');
  try {
    const seed = seedExchange(base, 'run-budget');
    const result = verifyDialogueExchange(evidenceFor(seed, 'run-budget', { budgetExceeded: true }));
    assert.equal(result.status, 'FAIL');
    assert.ok(result.reasons.some((r) => r.includes('budget exceeded')));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('parseFinalResult: extracts the last structured JSON line', () => {
  const stdout = [
    'thinking...',
    '{"question_mid":"m1","answer_mid":"m2","label_a":"a1b2c3d4e5f60718293a4b5c6d7e8f90","label_b":"f0e1d2c3b4a5968778695a4b3c2d1e0f"}',
    'done',
  ].join('\n');
  const parsed = parseFinalResult(stdout);
  assert.equal(parsed?.questionMid, 'm1');
  assert.equal(parsed?.answerMid, 'm2');
  assert.equal(parsed?.labelASha256, A_LABEL_SHA);
  assert.equal(parseFinalResult('no json here'), null);
});
