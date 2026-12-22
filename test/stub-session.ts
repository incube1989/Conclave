/**
 * ARCH-003.3 · scripted stand-in for the SourceCraft wrapper + OpenCode run
 * (NO LLM, test fixture only).
 *
 * The session-resume stand injects this as the `src` binary so the A1 -> B -> A2
 * lifecycle can be exercised end to end without any provider. It emulates the
 * confirmed command shapes:
 *
 *   <src> code --skip-update -- run --format json <message>              (A1 / B)
 *   <src> code --skip-update -- run --format json --session <id> <message> (A2)
 *   <src> code --skip-update -- run --format json --session <id> --fork <message>
 *
 * Key behaviours it models (so negative tests are meaningful):
 *   - it emits a machine-readable external stream id on stdout;
 *   - `--session <id>` continues the stream when it exists and CREATES A NEW
 *     stream when it does not (the documented caveat) — the id alone is not
 *     proof of context restoration;
 *   - a stream carries a small `memory` (label1 + question mid) so a continued
 *     stream "remembers" the first turn, while a fresh/forked stream does not
 *     (fork keeps memory but gets a NEW id);
 *   - with no `--session` and CONCLAVE_STUB_PICK_LAST=1 it picks the most recent
 *     stream (the "last session" anti-pattern).
 *
 * It is NOT a model and NOT part of the product; it never counts as the live run.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { initializeClient, StdioClient, type RpcMessage } from '../src/stdio-client.js';

interface OpenCodeConfig {
  readonly mcp?: {
    readonly conclave?: {
      readonly command?: readonly string[];
      readonly environment?: Record<string, string>;
    };
  };
}

interface StreamMemory {
  label1?: string;
  questionMid?: string;
  answerMid?: string;
}

interface StreamFile {
  profile: string;
  memory: StreamMemory;
}

function structured(message: RpcMessage): Record<string, unknown> {
  const result = message.result as { structuredContent?: Record<string, unknown> } | undefined;
  return result?.structuredContent ?? {};
}

function call(client: StdioClient, name: string, args: unknown): Promise<RpcMessage> {
  return client.call('tools/call', { name, arguments: args });
}

/** All 32-hex tokens (128-bit labels) in a text, in order of appearance. */
function hexLabels(text: string): string[] {
  return text.match(/[0-9a-f]{32}/g) ?? [];
}

function marker(text: string, name: string): string | null {
  const match = new RegExp(`${name}=([0-9a-f]{32})`).exec(text);
  return match?.[1] ?? null;
}

/**
 * R4.2/R6.2 fixtures: embed a secret label with different surrounding
 * characters, so token-boundary detection can be exercised. The default (and
 * `1`) is a bare, separator-surrounded label.
 */
function embedLabel(label: string, mode: string): string {
  switch (mode) {
    case 'prefix':
      return `ID-${label}`;
    case 'suffix':
      return `${label}-end`;
    case 'embedded':
      return `x${label}y`;
    case 'letters':
      return `ab${label}cd`;
    default:
      return label;
  }
}

function streamDir(): string {
  const dir = process.env['CONCLAVE_STUB_STREAM_DIR'];
  if (dir === undefined || dir === '') {
    throw new Error('stub: CONCLAVE_STUB_STREAM_DIR is required');
  }
  return dir;
}

function streamPath(id: string): string {
  return path.join(streamDir(), `${id}.json`);
}

function readStream(id: string): StreamFile | null {
  const file = streamPath(id);
  if (!existsSync(file)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as StreamFile;
    return { profile: parsed.profile ?? '?', memory: parsed.memory ?? {} };
  } catch {
    return null;
  }
}

function writeStream(id: string, data: StreamFile): void {
  mkdirSync(streamDir(), { recursive: true });
  writeFileSync(streamPath(id), JSON.stringify(data), 'utf8');
}

function newStreamId(): string {
  return randomBytes(8).toString('hex');
}

/** Most recently modified stream id (the "last session" anti-pattern). */
function latestStreamId(): string | null {
  const dir = streamDir();
  if (!existsSync(dir)) {
    return null;
  }
  let best: { id: string; mtime: number } | null = null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const id = name.slice(0, -'.json'.length);
    const mtime = statSync(path.join(dir, name)).mtimeMs;
    if (best === null || mtime > best.mtime) {
      best = { id, mtime };
    }
  }
  return best?.id ?? null;
}

/** Most recent stream id owned by a given profile (R1 collision fixture). */
function latestStreamIdForProfile(profile: string): string | null {
  const dir = streamDir();
  if (!existsSync(dir)) {
    return null;
  }
  let best: { id: string; mtime: number } | null = null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const id = name.slice(0, -'.json'.length);
    const file = readStream(id);
    if (file === null || file.profile !== profile) {
      continue;
    }
    const mtime = statSync(path.join(dir, name)).mtimeMs;
    if (best === null || mtime > best.mtime) {
      best = { id, mtime };
    }
  }
  return best?.id ?? null;
}

function emit(event: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(event) + '\n');
}

interface Parsed {
  readonly message: string;
  readonly sessionId: string | null;
  readonly fork: boolean;
  readonly isRun: boolean;
}

function parseArgs(argv: readonly string[]): Parsed {
  const sep = argv.indexOf('--');
  const oc = sep >= 0 ? argv.slice(sep + 1) : argv;
  const isRun = oc[0] === 'run';
  const sessionIdx = oc.indexOf('--session');
  const sessionId = sessionIdx >= 0 ? (oc[sessionIdx + 1] ?? null) : null;
  const fork = oc.includes('--fork');
  const message = oc.length > 0 ? (oc[oc.length - 1] ?? '') : '';
  return { message, sessionId, fork, isRun };
}

/** Resolve the effective stream id + memory for an A2 launch. */
function resolveContinuation(p: Parsed): { id: string; memory: StreamMemory } {
  const dir = streamDir();
  const empty: StreamMemory = {};
  if (p.sessionId !== null) {
    if (p.fork) {
      const base = readStream(p.sessionId);
      return { id: newStreamId(), memory: base?.memory ?? empty };
    }
    const existing = readStream(p.sessionId);
    // "--session creates a new session if the specified one does not exist".
    return { id: p.sessionId, memory: existing?.memory ?? empty };
  }
  if (process.env['CONCLAVE_STUB_PICK_LAST'] === '1') {
    const last = latestStreamId();
    if (last !== null) {
      return { id: last, memory: readStream(last)?.memory ?? empty };
    }
  }
  void dir;
  return { id: newStreamId(), memory: empty };
}

async function openClient(cwd: string): Promise<{ client: StdioClient; profile: string }> {
  const config = JSON.parse(readFileSync(path.join(cwd, 'opencode.json'), 'utf8')) as OpenCodeConfig;
  const server = config.mcp?.conclave;
  const command = server?.command;
  const environment = server?.environment;
  if (command === undefined || command.length === 0 || environment === undefined) {
    throw new Error('stub: missing conclave MCP config in opencode.json');
  }
  const profile = environment['CONCLAVE_PROFILE'] ?? '?';
  const client = new StdioClient({
    command: command[0] as string,
    args: command.slice(1),
    env: { ...process.env, ...environment },
    cwd,
  });
  await initializeClient(client, `stub-${profile}`);
  await call(client, 'brief', {});
  return { client, profile };
}

async function runA1(cwd: string, message: string): Promise<void> {
  const id = newStreamId();
  const label1 = marker(message, 'MEMORY_LABEL') ?? '';
  const label2 = marker(message, 'QUESTION_LABEL') ?? '';
  writeStream(id, { profile: 'A', memory: { label1 } });
  if (process.env['CONCLAVE_STUB_NO_STREAM_ID'] !== '1') {
    emit({ type: 'stream', stream_id: id, role: 'A1' });
  }

  const { client } = await openClient(cwd);
  try {
    if (process.env['CONCLAVE_STUB_NO_QUESTION'] === '1') {
      // Fail-fast fixture: A1 exits cleanly but publishes NO question.
      emit({ type: 'result', role: 'A1', question_mid: null });
      return;
    }
    const qLeakMode = process.env['CONCLAVE_STUB_Q_LEAK_LABEL1'];
    const qText =
      qLeakMode !== undefined && qLeakMode !== ''
        ? `Вопрос от A: как безопасно повторить отправку после сбоя между запуском и подтверждением? Метка ${label2} и ${embedLabel(label1, qLeakMode)}`
        : `Вопрос от A: как безопасно повторить отправку после сбоя между запуском и подтверждением? Метка ${label2}`;
    const q = structured(
      await call(client, 'send', {
        to: 'B',
        text: qText,
        expects_reply: true,
        client_msg_id: 'a-q1',
      }),
    );
    const memory: StreamMemory = { label1, questionMid: String(q.mid ?? '') };
    writeStream(id, { profile: 'A', memory });
    emit({ type: 'result', role: 'A1', question_mid: memory.questionMid });
    if (process.env['CONCLAVE_STUB_FAIL_AFTER_QUESTION'] === '1') {
      // R4.3 fixture: publish the (possibly leaking) question, then fail the
      // child so cleanup must still run on a non-zero-exit path.
      throw new Error('stub: injected failure after publishing the question');
    }
  } finally {
    client.end();
    await client.waitExit();
  }
}

async function runB(cwd: string, message: string): Promise<void> {
  // R1 fixture: force B's external stream id to collide with A1's.
  const id =
    process.env['CONCLAVE_STUB_B_COPY_A_STREAM'] === '1'
      ? (latestStreamIdForProfile('A') ?? newStreamId())
      : newStreamId();
  writeStream(id, { profile: 'B', memory: {} });
  emit({ type: 'stream', stream_id: id, role: 'B' });

  const { client } = await openClient(cwd);
  try {
    if (process.env['CONCLAVE_STUB_NO_ANSWER'] === '1') {
      emit({ type: 'result', role: 'B', answer_mid: null });
      return;
    }
    const label3 = marker(message, 'ANSWER_LABEL') ?? '';
    const inbox = structured(await call(client, 'inbox', { wait_ms: 45_000 }));
    if (inbox.status !== 'delivered') {
      emit({ type: 'result', role: 'B', status: 'timeout' });
      return;
    }
    const qText = String(inbox.text ?? '');
    const qMid = String(inbox.mid ?? '');
    const label2 = hexLabels(qText)[0] ?? '';
    let leakClause = '';
    const rLeakMode = process.env['CONCLAVE_STUB_R_LEAK_LABEL1'];
    if (rLeakMode !== undefined && rLeakMode !== '') {
      // Fixture: plant label1 (taken from A's stream memory) into B's answer.
      const aStream = latestStreamIdForProfile('A');
      const mem = aStream !== null ? readStream(aStream)?.memory : undefined;
      const leak = mem?.label1 ?? '';
      if (leak !== '') {
        leakClause = ` Утечка ${embedLabel(leak, rLeakMode)}.`;
      }
    }
    const rText = `Ответ от B: повтор безопасен при идемпотентном ключе. Метка ${label2} и ${label3}.${leakClause}`;
    await call(client, 'send', {
      to: 'A',
      text: rText,
      expects_reply: false,
      client_msg_id: 'b-r1',
      reply_to: qMid,
    });
    emit({ type: 'result', role: 'B', answer_mid: 'ok' });
  } finally {
    client.end();
    await client.waitExit();
  }
}

async function runA2(cwd: string, p: Parsed): Promise<void> {
  const { id, memory } = resolveContinuation(p);
  writeStream(id, { profile: 'A', memory });
  emit({ type: 'stream', stream_id: id, role: 'A2' });

  const { client } = await openClient(cwd);
  try {
    const qMid = memory.questionMid ?? '';
    let answerMid = '';
    let label2 = '';
    let label3 = '';
    let conclusion = '';
    if (qMid !== '') {
      const inbox = structured(await call(client, 'inbox', { reply_to: qMid, wait_ms: 45_000 }));
      if (inbox.status === 'delivered') {
        answerMid = String(inbox.mid ?? '');
        const labels = hexLabels(String(inbox.text ?? ''));
        label2 = labels[0] ?? '';
        label3 = labels[1] ?? '';
        conclusion = 'Повтор безопасен при идемпотентном ключе и одном ответе на прогон.';
      }
    }
    const cLeakMode = process.env['CONCLAVE_STUB_CONCLUSION_LEAK'];
    const conclusionText =
      cLeakMode !== undefined && cLeakMode !== ''
        ? `Вывод содержит метку ${embedLabel(memory.label1 ?? '', cLeakMode)}`
        : conclusion;
    const final = {
      conclave_final: true,
      question_mid: qMid,
      answer_mid: answerMid,
      label1: memory.label1 ?? '',
      label2,
      label3,
      conclusion: conclusionText,
    };
    // R3/R3.1 fixtures: how the final answer is carried.
    const mode =
      process.env['CONCLAVE_STUB_FINAL_MODE'] ??
      (process.env['CONCLAVE_STUB_NESTED_FINAL'] === '1' ? 'nested_text' : 'direct');
    if (mode === 'nested_text') {
      emit({ type: 'message', text: JSON.stringify(final) });
    } else if (mode === 'tool') {
      emit({ type: 'tool_result', output: final });
    } else if (mode === 'unknown') {
      emit({ type: 'mystery_event', payload: final });
    } else {
      emit(final);
    }
  } finally {
    client.end();
    await client.waitExit();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const p = parseArgs(argv);
  const cwd = process.cwd();

  const counter = process.env['CONCLAVE_STUB_COUNTER'];
  const role = /ROLE=(A1|B|A2)/.exec(p.message)?.[1] ?? null;
  if (counter !== undefined && counter !== '') {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(counter, `${role ?? '?'}\n`, 'utf8');
  }

  if (!p.isRun) {
    // Non-run subcommands (e.g. service status) are not modelled here.
    return;
  }

  const failRole = process.env['CONCLAVE_STUB_FAIL_ROLE'];
  if (role !== null && failRole === role) {
    // Emit the stream id (when applicable) then fail with a non-zero code.
    if (role === 'A2') {
      emit({ type: 'stream', stream_id: newStreamId(), role: 'A2' });
    }
    process.stderr.write(`stub: injected failure for role ${role}\n`);
    process.exit(3);
  }

  if (role === 'A1') {
    await runA1(cwd, p.message);
  } else if (role === 'B') {
    await runB(cwd, p.message);
  } else if (role === 'A2') {
    await runA2(cwd, p);
  } else {
    // No recognizable role: emulate a CLI that starts a stream and stops.
    emit({ type: 'stream', stream_id: newStreamId(), role: 'UNKNOWN' });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`stub: ${(error as Error).message}\n`);
  process.exit(1);
});
