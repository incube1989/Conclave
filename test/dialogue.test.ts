/**
 * ARCH-003.2 · dialogue integration tests (D2–D5).
 *
 * These spawn the REAL compiled dialogue stdio server as child processes and
 * talk JSON-RPC to them. No LLM, no network. The live pair (D6) is performed
 * separately by the project owner via the stand script.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { verifyDialogue } from '../src/dialogue-verify.js';
import { listMessages } from '../src/room.js';
import { initializeClient, StdioClient, type RpcMessage } from '../src/stdio-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DIALOGUE_ENTRY = path.resolve(HERE, '..', 'src', 'dialogue.js');

function tmpDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runId(tag: string): string {
  return `${tag}-${randomBytes(4).toString('hex')}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function dialogueEnv(
  profile: 'A' | 'B',
  rid: string,
  roomDir: string,
  journalDir: string,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CONCLAVE_PROFILE: profile,
    CONCLAVE_RUN_ID: rid,
    CONCLAVE_ROOM_DIR: roomDir,
    CONCLAVE_JOURNAL_DIR: journalDir,
    CONCLAVE_RUN_MODE: 'test',
  };
}

function start(
  profile: 'A' | 'B',
  rid: string,
  roomDir: string,
  journalDir: string,
  cwd?: string,
): StdioClient {
  return new StdioClient({
    command: process.execPath,
    args: [DIALOGUE_ENTRY],
    env: dialogueEnv(profile, rid, roomDir, journalDir),
    ...(cwd !== undefined ? { cwd } : {}),
  });
}

function callTool(client: StdioClient, name: string, args: unknown): Promise<RpcMessage> {
  return client.call('tools/call', { name, arguments: args });
}

function payload(message: RpcMessage): Record<string, unknown> {
  const result = message.result as { structuredContent?: Record<string, unknown> } | undefined;
  return result?.structuredContent ?? {};
}

function toolNames(message: RpcMessage): string[] {
  const result = message.result as { tools: Array<{ name: string }> };
  return result.tools.map((tool) => tool.name).sort();
}

function toolError(message: RpcMessage): { code: number; message: string } | undefined {
  return message.error;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

// ---------------------------------------------------------------------------
// D2 · two real servers, different cwd with spaces, three tools, one run
// ---------------------------------------------------------------------------
test('D2: two servers from cwd with spaces expose three tools and one run', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave d2 ');
  const cwdA = path.join(base, 'cwd a');
  const cwdB = path.join(base, 'cwd b');
  mkdirSync(cwdA, { recursive: true });
  mkdirSync(cwdB, { recursive: true });
  const room = path.join(base, 'room');
  const rid = runId('d2');
  const a = start('A', rid, room, path.join(base, 'journal a'), cwdA);
  const b = start('B', rid, room, path.join(base, 'journal b'), cwdB);
  try {
    await initializeClient(a, 'd2-a');
    await initializeClient(b, 'd2-b');

    assert.deepEqual(toolNames(await a.call('tools/list', {})), ['brief', 'inbox', 'send']);
    assert.deepEqual(toolNames(await b.call('tools/list', {})), ['brief', 'inbox', 'send']);

    const pa = payload(await callTool(a, 'brief', {}));
    const pb = payload(await callTool(b, 'brief', {}));
    assert.equal(pa.pid, 'A');
    assert.equal(pa.role, 'Developer');
    assert.equal(pb.pid, 'B');
    assert.equal(pb.role, 'Architect');
    assert.equal(pa.run_id, rid);
    assert.equal(pb.run_id, rid);
    assert.equal(pa.workspace, 'lab');
    assert.equal(pa.channel, 'general');
    assert.notEqual(str(pa.session_id), str(pb.session_id));
  } finally {
    a.end();
    b.end();
    await Promise.all([a.waitExit(), b.waitExit()]);
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D3 · full exchange, both arrival orders, exactly two room messages
// ---------------------------------------------------------------------------
async function runExchange(
  base: string,
  rid: string,
  waitFirst: boolean,
): Promise<{ qMid: string; rMid: string; room: string }> {
  const room = path.join(base, 'room');
  const a = start('A', rid, room, path.join(base, 'ja'));
  const b = start('B', rid, room, path.join(base, 'jb'));
  try {
    await initializeClient(a, 'd3-a');
    await initializeClient(b, 'd3-b');

    const qText = 'Question: how to resend safely? label LBL-A';
    const rText = 'Answer: resend is safe; LBL-A and LBL-B';

    let qMid: string;
    if (waitFirst) {
      const pending = callTool(b, 'inbox', { wait_ms: 10000 });
      await delay(120);
      qMid = str(
        payload(await callTool(a, 'send', { to: 'B', text: qText, expects_reply: true, client_msg_id: 'aq' })).mid,
      );
      const got = payload(await pending);
      assert.equal(got.status, 'delivered');
      assert.equal(got.mid, qMid);
      assert.equal(got.from, 'A');
      assert.equal(got.text, qText);
    } else {
      qMid = str(
        payload(await callTool(a, 'send', { to: 'B', text: qText, expects_reply: true, client_msg_id: 'aq' })).mid,
      );
      const got = payload(await callTool(b, 'inbox', { wait_ms: 1000 }));
      assert.equal(got.status, 'delivered');
      assert.equal(got.mid, qMid);
      assert.equal(got.text, qText);
    }

    const rMid = str(
      payload(
        await callTool(b, 'send', {
          to: 'A',
          text: rText,
          expects_reply: false,
          client_msg_id: 'br',
          reply_to: qMid,
        }),
      ).mid,
    );

    const gotR = payload(await callTool(a, 'inbox', { reply_to: qMid, wait_ms: 5000 }));
    assert.equal(gotR.status, 'delivered');
    assert.equal(gotR.mid, rMid);
    assert.equal(gotR.reply_to, qMid);
    assert.equal(gotR.text, rText);
    return { qMid, rMid, room };
  } finally {
    a.end();
    b.end();
    await Promise.all([a.waitExit(), b.waitExit()]);
  }
}

test('D3a: B waits first; A sends; B answers; A reads reply', { timeout: 30000 }, async () => {
  const base = tmpDir('conclave-d3a-');
  try {
    const { room } = await runExchange(base, runId('d3a'), true);
    const messages = listMessages(room);
    assert.equal(messages.length, 2);
    assert.equal(messages.filter((m) => m.from === 'A').length, 1);
    assert.equal(messages.filter((m) => m.from === 'B').length, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('D3b: message already present before inbox', { timeout: 30000 }, async () => {
  const base = tmpDir('conclave-d3b-');
  try {
    const { room } = await runExchange(base, runId('d3b'), false);
    assert.equal(listMessages(room).length, 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D4 · rejections, conflicts, isolation, no partial reads, final verification
// ---------------------------------------------------------------------------
test('D4a: author substitution, wrong addressee and wrong link are rejected', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d4a-');
  const room = path.join(base, 'room');
  const rid = runId('d4a');
  const a = start('A', rid, room, path.join(base, 'ja'));
  const b = start('B', rid, room, path.join(base, 'jb'));
  try {
    await initializeClient(a, 'd4a-a');
    await initializeClient(b, 'd4a-b');

    const injected = await callTool(a, 'send', {
      to: 'B',
      text: 'x',
      expects_reply: true,
      client_msg_id: 'k',
      from: 'B',
    });
    assert.equal(toolError(injected)?.code, -32602);

    const self = await callTool(a, 'send', { to: 'A', text: 'x', expects_reply: true, client_msg_id: 'k' });
    assert.equal(toolError(self)?.code, -32602);

    const wrongLink = await callTool(b, 'send', {
      to: 'A',
      text: 'r',
      expects_reply: false,
      client_msg_id: 'br',
      reply_to: 'm-foreign',
    });
    assert.equal(toolError(wrongLink)?.code, -32602);
  } finally {
    a.end();
    b.end();
    await Promise.all([a.waitExit(), b.waitExit()]);
    rmSync(base, { recursive: true, force: true });
  }
});

test('D4b: key conflict rejected, repeat idempotent, one file remains', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d4b-');
  const room = path.join(base, 'room');
  const rid = runId('d4b');
  const a = start('A', rid, room, path.join(base, 'ja'));
  try {
    await initializeClient(a, 'd4b-a');
    const first = payload(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'k' }));
    const repeat = payload(await callTool(a, 'send', { to: 'B', text: 'q', expects_reply: true, client_msg_id: 'k' }));
    assert.equal(repeat.mid, first.mid);
    assert.equal(repeat.idempotent, true);
    const conflict = await callTool(a, 'send', { to: 'B', text: 'other', expects_reply: true, client_msg_id: 'k' });
    assert.equal(toolError(conflict)?.code, -32602);
    assert.equal(listMessages(room).length, 1);
  } finally {
    a.end();
    await a.waitExit();
    rmSync(base, { recursive: true, force: true });
  }
});

test('D4c: concurrent duplicate from two processes yields one file and one mid', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d4c-');
  const room = path.join(base, 'room');
  const rid = runId('d4c');
  const a1 = start('A', rid, room, path.join(base, 'j1'));
  const a2 = start('A', rid, room, path.join(base, 'j2'));
  try {
    await initializeClient(a1, 'd4c-1');
    await initializeClient(a2, 'd4c-2');
    const args = { to: 'B', text: 'same', expects_reply: true, client_msg_id: 'dup' };
    const [r1, r2] = await Promise.all([callTool(a1, 'send', args), callTool(a2, 'send', args)]);
    assert.equal(str(payload(r1).mid), str(payload(r2).mid));
    assert.equal(listMessages(room).length, 1);
  } finally {
    a1.end();
    a2.end();
    await Promise.all([a1.waitExit(), a2.waitExit()]);
    rmSync(base, { recursive: true, force: true });
  }
});

test('D4d: two run_ids sharing one room do not cross', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d4d-');
  const room = path.join(base, 'room');
  const rid1 = runId('d4d-1');
  const rid2 = runId('d4d-2');
  const a1 = start('A', rid1, room, path.join(base, 'j1'));
  const b2 = start('B', rid2, room, path.join(base, 'j2'));
  try {
    await initializeClient(a1, 'd4d-1');
    await initializeClient(b2, 'd4d-2');
    await callTool(a1, 'send', { to: 'B', text: 'for run1', expects_reply: true, client_msg_id: 'k' });
    const other = payload(await callTool(b2, 'inbox', { wait_ms: 200 }));
    assert.equal(other.status, 'timeout');
    assert.equal(listMessages(room).filter((m) => m.run_id === rid2).length, 0);
    assert.equal(listMessages(room).filter((m) => m.run_id === rid1).length, 1);
  } finally {
    a1.end();
    b2.end();
    await Promise.all([a1.waitExit(), b2.waitExit()]);
    rmSync(base, { recursive: true, force: true });
  }
});

test('D4e: final verification passes for a real exchange and fails on tamper', { timeout: 30000 }, async () => {
  const base = tmpDir('conclave-d4e-');
  try {
    const rid = runId('d4e');
    const { qMid, rMid, room } = await runExchange(base, rid, false);
    // Recover the two session ids from the stored messages.
    const stored = listMessages(room);
    const q = stored.find((m) => m.mid === qMid);
    const r = stored.find((m) => m.mid === rMid);
    assert.ok(q !== undefined && r !== undefined);
    const exp = {
      runId: rid,
      aSessionId: q?.session_id ?? '',
      bSessionId: r?.session_id ?? '',
      aLabel: 'LBL-A',
      bLabel: 'LBL-B',
      questionMid: qMid,
      answerMid: rMid,
      aFinalText: `question_mid=${qMid} answer_mid=${rMid} label_a=LBL-A label_b=LBL-B`,
    };
    assert.equal(verifyDialogue(room, exp).ok, true);

    // Tamper the stored answer directly (bypassing the no-overwrite publish):
    // its text hash no longer matches, so the record is rejected.
    const answerFile = path.join(room, `${rMid}.json`);
    const original = JSON.parse(readFileSync(answerFile, 'utf8')) as Record<string, unknown>;
    writeFileSync(answerFile, JSON.stringify({ ...original, text: 'rewritten' }));
    assert.equal(verifyDialogue(room, exp).ok, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D5 · empty inbox, timeout, EOF during wait, clean restart, stdout, gitignore
// ---------------------------------------------------------------------------
test('D5a: empty inbox returns an explicit timeout after wait_ms', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d5a-');
  const room = path.join(base, 'room');
  const rid = runId('d5a');
  const b = start('B', rid, room, path.join(base, 'jb'));
  try {
    await initializeClient(b, 'd5a-b');
    const started = Date.now();
    const out = payload(await callTool(b, 'inbox', { wait_ms: 150 }));
    assert.equal(out.status, 'timeout');
    assert.ok(Number(out.waited_ms) >= 140, `waited ${String(out.waited_ms)}ms`);
    assert.ok(Date.now() - started >= 140);
  } finally {
    b.end();
    await b.waitExit();
    rmSync(base, { recursive: true, force: true });
  }
});

test('D5b: EOF during a long wait releases the process cleanly', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d5b-');
  const room = path.join(base, 'room');
  const rid = runId('d5b');
  const b = start('B', rid, room, path.join(base, 'jb'));
  await initializeClient(b, 'd5b-b');
  void callTool(b, 'inbox', { wait_ms: 30000 });
  await delay(150);
  b.end();
  const code = await b.waitExit();
  assert.equal(code, 0);
  rmSync(base, { recursive: true, force: true });
});

test('D5c: repeated clean start with a new run works', { timeout: 30000 }, async () => {
  const base1 = tmpDir('conclave-d5c1-');
  const base2 = tmpDir('conclave-d5c2-');
  try {
    await runExchange(base1, runId('d5c1'), false);
    const { room } = await runExchange(base2, runId('d5c2'), true);
    assert.equal(listMessages(room).length, 2);
  } finally {
    rmSync(base1, { recursive: true, force: true });
    rmSync(base2, { recursive: true, force: true });
  }
});

test('D5d: stdout carries protocol only', { timeout: 20000 }, async () => {
  const base = tmpDir('conclave-d5d-');
  const room = path.join(base, 'room');
  const rid = runId('d5d');
  const a = start('A', rid, room, path.join(base, 'ja'));
  try {
    await initializeClient(a, 'd5d-a');
    await a.call('tools/list', {});
    await callTool(a, 'brief', {});
    assert.ok(a.stdoutLines.length >= 3);
    for (const line of a.stdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc: string };
      assert.equal(parsed.jsonrpc, '2.0');
    }
  } finally {
    a.end();
    await a.waitExit();
    rmSync(base, { recursive: true, force: true });
  }
});

test('D5e: stand files are ignored by Git', () => {
  const gitignore = readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  assert.ok(gitignore.includes('.conclave-local'), 'expected .conclave-local in .gitignore');
});
