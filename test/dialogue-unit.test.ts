/**
 * ARCH-003.2 · dialogue unit tests (no child process, no LLM).
 *
 * Cover room transport, exchange verification and the dialogue handler's
 * validation/rejection rules in-process. The full stdio path (D2–D5) is in
 * test/dialogue.test.ts.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { verifyDialogue, type DialogueExpectations } from '../src/dialogue-verify.js';
import { sha256Hex } from '../src/journal.js';
import {
  createRoomMessage,
  deriveMid,
  listMessages,
  parseMessage,
  publishMessage,
  readMessage,
  sameRequestContent,
} from '../src/room.js';
import type { RpcResponse } from '../src/rpc.js';

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeCtx(profile: 'A' | 'B', runId: string, roomDir: string, journalDir: string): DialogueContext {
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

async function callTool(
  ctx: DialogueContext,
  name: string,
  args: unknown,
): Promise<RpcResponse> {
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
  const error = (response as { error?: { code: number; message: string } }).error;
  return error ?? null;
}

test('room: deriveMid is deterministic and client_msg_id scoped', () => {
  const a = deriveMid('run1', 'A', 'k1');
  const b = deriveMid('run1', 'A', 'k1');
  const c = deriveMid('run1', 'B', 'k1');
  const d = deriveMid('run2', 'A', 'k1');
  const e = deriveMid('run1', 'A', 'k2');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.notEqual(a, e);
  assert.match(a, /^m[0-9a-f]{24}$/);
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
    ts: '2026-12-22T00:00:00.000Z',
  });
  assert.equal(msg.mid, deriveMid('run1', 'A', 'k1'));
  assert.equal(msg.text_sha256, sha256Hex('hello'));
  assert.equal(msg.session_id, 'sess-a');
  assert.equal(msg.reply_to, null);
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
      ts: '2026-12-22T00:00:00.000Z',
    });
    assert.equal(publishMessage(dir, msg).status, 'published');
    const second = publishMessage(dir, msg);
    assert.equal(second.status, 'exists');
    assert.equal(listMessages(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('room: sameRequestContent ignores ts but catches text changes', () => {
  const base = {
    mid: 'm0',
    run_id: 'r',
    from: 'A' as const,
    to: 'B' as const,
    session_id: 's',
    text: 'x',
    text_sha256: sha256Hex('x'),
    expects_reply: true,
    reply_to: null,
    client_msg_id: 'k',
    ts: '2026-12-22T00:00:00.000Z',
  };
  const same = { ...base, ts: '2026-12-22T00:00:05.000Z' };
  const diff = { ...base, text: 'y', text_sha256: sha256Hex('y') };
  assert.equal(sameRequestContent(base, same), true);
  assert.equal(sameRequestContent(base, diff), false);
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
    ts: '2026-12-22T00:00:00.000Z',
  });
  const raw = JSON.stringify({ ...msg, text: 'tampered' });
  assert.equal(parseMessage(raw), null);
});

test('room: listMessages is oldest-first and ignores temp/foreign files', () => {
  const dir = tmpDir('conclave-room-list-');
  try {
    writeFileSync(path.join(dir, '.tmp-ignored'), '{}');
    writeFileSync(path.join(dir, 'notes.txt'), 'x');
    publishMessage(dir, createRoomMessage({ runId: 'r', from: 'A', to: 'B', sessionId: 's', text: 'first', expectsReply: true, replyTo: null, clientMsgId: 'k1', ts: '2026-12-22T00:00:01.000Z' }));
    publishMessage(dir, createRoomMessage({ runId: 'r', from: 'B', to: 'A', sessionId: 's2', text: 'second', expectsReply: false, replyTo: 'm0', clientMsgId: 'k2', ts: '2026-12-22T00:00:02.000Z' }));
    const msgs = listMessages(dir);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0]?.text, 'first');
    assert.equal(msgs[1]?.text, 'second');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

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
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: brief rejects injected arguments', async () => {
  const room = tmpDir('conclave-h-brief2-');
  const journal = tmpDir('conclave-h-brief2-j-');
  try {
    const ctx = makeCtx('A', 'run-x', room, journal);
    const response = await callTool(ctx, 'brief', { pid: 'B' });
    assert.equal(errorOf(response)?.code, -32602);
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
    const response = await callTool(ctx, 'nope', {});
    assert.equal(errorOf(response)?.code, -32602);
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
    const unknownField = await callTool(a, 'send', {
      to: 'B',
      text: 'x',
      expects_reply: true,
      client_msg_id: 'k',
      pid: 'B',
    });
    assert.equal(errorOf(unknownField)?.code, -32602);

    const self = await callTool(a, 'send', { to: 'A', text: 'x', expects_reply: true, client_msg_id: 'k' });
    assert.equal(errorOf(self)?.code, -32602);

    const badTo = await callTool(a, 'send', { to: 'C', text: 'x', expects_reply: true, client_msg_id: 'k' });
    assert.equal(errorOf(badTo)?.code, -32602);

    const wrongDirection = await callTool(a, 'send', { to: 'B', text: 'x', expects_reply: false, client_msg_id: 'k' });
    assert.equal(errorOf(wrongDirection)?.code, -32602);

    const questionWithReplyTo = await callTool(a, 'send', {
      to: 'B',
      text: 'x',
      expects_reply: true,
      client_msg_id: 'k',
      reply_to: 'm0',
    });
    assert.equal(errorOf(questionWithReplyTo)?.code, -32602);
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
    const empty = await callTool(a, 'send', { to: 'B', text: '   ', expects_reply: true, client_msg_id: 'k' });
    assert.equal(errorOf(empty)?.code, -32602);
    const long = await callTool(a, 'send', {
      to: 'B',
      text: 'x'.repeat(MAX_TEXT_LENGTH + 1),
      expects_reply: true,
      client_msg_id: 'k',
    });
    assert.equal(errorOf(long)?.code, -32602);
    const noKey = await callTool(a, 'send', { to: 'B', text: 'x', expects_reply: true, client_msg_id: '  ' });
    assert.equal(errorOf(noKey)?.code, -32602);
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

    const noReplyTo = await callTool(b, 'send', { to: 'A', text: 'r', expects_reply: false, client_msg_id: 'br' });
    assert.equal(errorOf(noReplyTo)?.code, -32602);

    const foreign = await callTool(b, 'send', {
      to: 'A',
      text: 'r',
      expects_reply: false,
      client_msg_id: 'br',
      reply_to: 'm-does-not-exist',
    });
    assert.equal(errorOf(foreign)?.code, -32602);

    const q = structured(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'aq' }));
    const qMid = q.mid as string;
    const r = await callTool(b, 'send', {
      to: 'A',
      text: 'r',
      expects_reply: false,
      client_msg_id: 'br',
      reply_to: qMid,
    });
    assert.equal(errorOf(r), null);

    const secondAnswer = await callTool(b, 'send', {
      to: 'A',
      text: 'r2',
      expects_reply: false,
      client_msg_id: 'br2',
      reply_to: qMid,
    });
    assert.equal(errorOf(secondAnswer)?.code, -32602);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

test('handler: one question per run; repeat is idempotent; conflict rejected', async () => {
  const room = tmpDir('conclave-h-one-');
  const journal = tmpDir('conclave-h-one-j-');
  try {
    const a = makeCtx('A', 'run-one', room, journal);
    const first = structured(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'k' }));
    const repeat = structured(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'k' }));
    assert.equal(repeat.mid, first.mid);
    assert.equal(repeat.idempotent, true);

    const conflict = await callTool(a, 'send', { to: 'B', text: 'different', expects_reply: true, client_msg_id: 'k' });
    assert.equal(errorOf(conflict)?.code, -32602);

    const secondQuestion = await callTool(a, 'send', { to: 'B', text: 'q2', expects_reply: true, client_msg_id: 'k2' });
    assert.equal(errorOf(secondQuestion)?.code, -32602);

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
    const timeout = structured(await callTool(b, 'inbox', { wait_ms: 0 }));
    assert.equal(timeout.status, 'timeout');

    const tooBig = await callTool(b, 'inbox', { wait_ms: MAX_WAIT_MS + 1 });
    assert.equal(errorOf(tooBig)?.code, -32602);

    const negative = await callTool(b, 'inbox', { wait_ms: -1 });
    assert.equal(errorOf(negative)?.code, -32602);

    const unknownField = await callTool(b, 'inbox', { wait_ms: 0, foo: 1 });
    assert.equal(errorOf(unknownField)?.code, -32602);
  } finally {
    rmSync(room, { recursive: true, force: true });
    rmSync(journal, { recursive: true, force: true });
  }
});

function seedExchange(dir: string, runId: string): { qMid: string; rMid: string } {
  const q = createRoomMessage({
    runId,
    from: 'A',
    to: 'B',
    sessionId: 'sess-a',
    text: 'Question with label LBL-A about resend safety',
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

function expectations(runId: string, qMid: string, rMid: string): DialogueExpectations {
  return {
    runId,
    aSessionId: 'sess-a',
    bSessionId: 'sess-b',
    aLabel: 'LBL-A',
    bLabel: 'LBL-B',
    questionMid: qMid,
    answerMid: rMid,
    aFinalText: `question_mid=${qMid} answer_mid=${rMid} label_a=LBL-A label_b=LBL-B`,
  };
}

test('verify: valid exchange passes', () => {
  const dir = tmpDir('conclave-verify-ok-');
  try {
    const { qMid, rMid } = seedExchange(dir, 'run-v');
    const result = verifyDialogue(dir, expectations('run-v', qMid, rMid));
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasons, []);
    assert.equal(result.observed.message_count, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: tampered text (hash mismatch) fails', () => {
  const dir = tmpDir('conclave-verify-tamper-');
  try {
    const { qMid, rMid } = seedExchange(dir, 'run-vt');
    const answerFile = path.join(dir, `${rMid}.json`);
    const original = JSON.parse(readFileSync(answerFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(answerFile, JSON.stringify({ ...original, text: 'rewritten' }));
    const result = verifyDialogue(dir, expectations('run-vt', qMid, rMid));
    assert.equal(result.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: wrong profile/session fails', () => {
  const dir = tmpDir('conclave-verify-profile-');
  try {
    const { qMid, rMid } = seedExchange(dir, 'run-vp');
    const exp = { ...expectations('run-vp', qMid, rMid), bSessionId: 'sess-a' };
    const result = verifyDialogue(dir, exp);
    assert.equal(result.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: stale exchange (since marker) fails', () => {
  const dir = tmpDir('conclave-verify-stale-');
  try {
    const { qMid, rMid } = seedExchange(dir, 'run-vs');
    const exp = { ...expectations('run-vs', qMid, rMid), since: '2027-01-01T00:00:00.000Z' };
    const result = verifyDialogue(dir, exp);
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some((r) => r.includes('older than the since marker')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: duplicate answer fails', () => {
  const dir = tmpDir('conclave-verify-dup-');
  try {
    const { qMid, rMid } = seedExchange(dir, 'run-vd');
    publishMessage(
      dir,
      createRoomMessage({
        runId: 'run-vd',
        from: 'B',
        to: 'A',
        sessionId: 'sess-b',
        text: 'Answer LBL-A and LBL-B again',
        expectsReply: false,
        replyTo: qMid,
        clientMsgId: 'br2',
        ts: '2026-12-22T10:00:09.000Z',
      }),
    );
    const result = verifyDialogue(dir, expectations('run-vd', qMid, rMid));
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some((r) => r.includes('answer')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify: readMessage returns the stored record', () => {
  const dir = tmpDir('conclave-verify-read-');
  try {
    const { qMid } = seedExchange(dir, 'run-vr');
    const stored = readMessage(dir, qMid);
    assert.equal(stored?.mid, qMid);
    assert.equal(readMessage(dir, 'missing'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
