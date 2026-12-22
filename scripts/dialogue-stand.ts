/**
 * ARCH-003.2 · D6 stand: prepare / launch / verify the two-agent dialogue.
 *
 * Default action is PREPARE ONLY (no provider, no quota):
 *   node dist/scripts/dialogue-stand.js --prepare [--run-id <id>]
 *
 * The provider launch is DISABLED by default and requires the explicit --live
 * flag (owner only). It spends quota on TWO `src do` runs:
 *   node dist/scripts/dialogue-stand.js --live [--run-id <id>] [--src <bin>]
 *
 * Other actions:
 *   node dist/scripts/dialogue-stand.js --verify --run-id <id>
 *   node dist/scripts/dialogue-stand.js --clean  --run-id <id>
 *
 * Design constraints (Tasks/ARCH-003.2_TWO_AGENT_DIALOGUE.md):
 * - two fixed profiles A/Developer and B/Architect, one run_id, one shared room;
 * - process args without a shell, two separate cwd, stdout of one agent is
 *   NEVER passed to the other;
 * - a single 120 s budget; on timeout/cancel only OUR children are killed;
 * - no auto-retries; no arbitrary commands taken from messages;
 * - synthetic text stays in the local room; the journal keeps ids/hashes only.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyDialogue, type DialogueExpectations } from '../src/dialogue-verify.js';
import { listMessages } from '../src/room.js';
import { initializeClient, StdioClient } from '../src/stdio-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const STAND_ROOT = path.join(ROOT, '.conclave-local', '003.2');
const DIALOGUE_ENTRY = path.join(ROOT, 'dist', 'src', 'dialogue.js');

/** Server limit for inbox.wait_ms. */
const WAIT_MS = 45_000;
/** Default overall budget for a live run. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** Grace period before SIGKILL when stopping children. */
const KILL_GRACE_MS = 3_000;

type Profile = 'A' | 'B';

interface RunMeta {
  readonly run_id: string;
  readonly created_at: string;
  readonly node: string;
  readonly dialogue_entry: string;
  readonly src_bin: string | null;
  readonly cwd_a: string;
  readonly cwd_b: string;
  readonly room_dir: string;
  readonly journal_a: string;
  readonly journal_b: string;
  readonly out_dir: string;
  readonly timeout_ms: number;
}

interface ParsedArgs {
  prepare: boolean;
  live: boolean;
  verify: boolean;
  clean: boolean;
  runId?: string;
  srcBin?: string;
  timeoutMs?: number;
}

const activeChildren = new Set<ChildProcess>();

function parseArgs(argv: readonly string[]): ParsedArgs {
  const args: ParsedArgs = { prepare: false, live: false, verify: false, clean: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--prepare') args.prepare = true;
    else if (flag === '--live') args.live = true;
    else if (flag === '--verify') args.verify = true;
    else if (flag === '--clean') args.clean = true;
    else if (flag === '--run-id') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('missing value for --run-id');
      args.runId = value;
      i += 1;
    } else if (flag === '--src') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('missing value for --src');
      args.srcBin = value;
      i += 1;
    } else if (flag === '--timeout-ms') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('missing value for --timeout-ms');
      args.timeoutMs = Number(value);
      i += 1;
    }
  }
  return args;
}

function newRunId(): string {
  return `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function profileEnv(
  profile: Profile,
  meta: RunMeta,
): Record<string, string> {
  return {
    CONCLAVE_PROFILE: profile,
    CONCLAVE_RUN_ID: meta.run_id,
    CONCLAVE_ROOM_DIR: meta.room_dir,
    CONCLAVE_JOURNAL_DIR: profile === 'A' ? meta.journal_a : meta.journal_b,
  };
}

function opencodeConfig(meta: RunMeta, profile: Profile): Record<string, unknown> {
  return {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      conclave: {
        type: 'local',
        command: [meta.node, meta.dialogue_entry],
        environment: profileEnv(profile, meta),
        enabled: true,
      },
    },
  };
}

function taskA(meta: RunMeta, aLabel: string): string {
  return [
    `Ты — A (Developer) в диагностическом стенде Conclave (run ${meta.run_id}).`,
    'Доступны ТОЛЬКО MCP-инструменты сервера conclave: brief, send, inbox.',
    'Запрещено: запускать shell, читать или писать файлы, передавать данные иным способом, имитировать результат.',
    '',
    '1) Вызови brief({}) и запомни свои pid, session_id, run_id.',
    '2) Сформируй ОДИН конкретный вопрос к B (Architect): как безопасно повторить отправку',
    '   сообщения после потери подтверждения доставки (идемпотентность, повтор, дубликаты).',
    `   В текст вопроса обязательно включи метку: ${aLabel}.`,
    "3) Отправь вопрос: send(to='B', text=<твой вопрос с меткой>, expects_reply=true, client_msg_id='a-q1').",
    '   Запомни mid вопроса.',
    `4) Вызови inbox(reply_to=<mid вопроса>, wait_ms=${WAIT_MS}) и дождись ответа.`,
    '5) В ФИНАЛЬНОМ ответе верни ровно эти строки (без лишнего текста):',
    '   question_mid=<mid вопроса>',
    '   answer_mid=<mid ответа>',
    `   label_a=${aLabel}`,
    '   label_b=<метка из ответа>',
    'Если инструмент недоступен — верни MCP_UNAVAILABLE. Если таймаут — верни TIMEOUT.',
    'Не начинай новый ход для проверки почты.',
  ].join('\n');
}

function taskB(meta: RunMeta, bLabel: string): string {
  return [
    `Ты — B (Architect) в диагностическом стенде Conclave (run ${meta.run_id}).`,
    'Доступны ТОЛЬКО MCP-инструменты сервера conclave: brief, send, inbox.',
    'Запрещено: запускать shell, читать или писать файлы, передавать данные иным способом, имитировать результат.',
    '',
    '1) Вызови brief({}) и запомни свои pid, session_id, run_id.',
    `2) Вызови inbox(wait_ms=${WAIT_MS}) и дождись адресованного тебе вопроса от A.`,
    '3) Прочитай вопрос. Сформулируй содержательный ответ с объяснением (как безопасно',
    '   повторить отправку после потери подтверждения). В ответе обязательно: повтори',
    `   метку, найденную в вопросе; добавь свою свежую метку: ${bLabel}.`,
    "4) Отправь ответ: send(to='A', text=<ответ>, expects_reply=false, reply_to=<mid вопроса>, client_msg_id='b-r1').",
    '5) Заверши ход. Не жди новых сообщений.',
  ].join('\n');
}

function prepareRun(runId: string, srcBin: string | undefined, timeoutMs: number): RunMeta {
  const dir = path.join(STAND_ROOT, runId);
  const meta: RunMeta = {
    run_id: runId,
    created_at: new Date().toISOString(),
    node: process.execPath,
    dialogue_entry: DIALOGUE_ENTRY,
    src_bin: srcBin ?? null,
    cwd_a: path.join(dir, 'a'),
    cwd_b: path.join(dir, 'b'),
    room_dir: path.join(dir, 'room'),
    journal_a: path.join(dir, 'journal-a'),
    journal_b: path.join(dir, 'journal-b'),
    out_dir: path.join(dir, 'out'),
    timeout_ms: timeoutMs,
  };

  if (existsSync(dir)) {
    throw new Error(`run directory already exists: ${dir}`);
  }
  mkdirSync(meta.cwd_a, { recursive: true });
  mkdirSync(meta.cwd_b, { recursive: true });
  mkdirSync(meta.room_dir, { recursive: true });
  mkdirSync(meta.journal_a, { recursive: true });
  mkdirSync(meta.journal_b, { recursive: true });
  mkdirSync(meta.out_dir, { recursive: true });

  const aLabel = randomBytes(16).toString('hex');
  const bLabel = randomBytes(16).toString('hex');

  writeJson(path.join(meta.cwd_a, 'opencode.json'), opencodeConfig(meta, 'A'));
  writeJson(path.join(meta.cwd_b, 'opencode.json'), opencodeConfig(meta, 'B'));
  writeFileSync(path.join(meta.cwd_a, 'task.txt'), taskA(meta, aLabel) + '\n', 'utf8');
  writeFileSync(path.join(meta.cwd_b, 'task.txt'), taskB(meta, bLabel) + '\n', 'utf8');
  writeJson(path.join(dir, 'labels.json'), { aLabel, bLabel });
  writeJson(path.join(dir, 'run.json'), meta);
  writeFileSync(path.join(meta.out_dir, 'start.txt'), new Date().toISOString() + '\n', 'utf8');

  return meta;
}

function loadMeta(runId: string): RunMeta {
  const file = path.join(STAND_ROOT, runId, 'run.json');
  if (!existsSync(file)) {
    throw new Error(`run not found: ${runId}`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as RunMeta;
}

function loadLabels(runId: string): { aLabel: string; bLabel: string } {
  const file = path.join(STAND_ROOT, runId, 'labels.json');
  return JSON.parse(readFileSync(file, 'utf8')) as { aLabel: string; bLabel: string };
}

async function preflightProfile(meta: RunMeta, profile: Profile): Promise<void> {
  const client = new StdioClient({
    command: meta.node,
    args: [meta.dialogue_entry],
    env: { ...process.env, ...profileEnv(profile, meta) },
    cwd: profile === 'A' ? meta.cwd_a : meta.cwd_b,
  });
  try {
    await initializeClient(client, `preflight-${profile}`);
    const list = await client.call('tools/list', {});
    const names = (list.result as { tools: Array<{ name: string }> }).tools
      .map((tool) => tool.name)
      .sort();
    if (names.join(',') !== 'brief,inbox,send') {
      throw new Error(`unexpected tools for ${profile}: ${names.join(',')}`);
    }
    const brief = await client.call('tools/call', { name: 'brief', arguments: {} });
    const payload = (brief.result as { structuredContent?: { pid?: string } }).structuredContent;
    if (payload?.pid !== profile) {
      throw new Error(`brief pid mismatch for ${profile}`);
    }
  } finally {
    client.end();
    await client.waitExit();
  }
}

async function preflight(meta: RunMeta): Promise<void> {
  if (!existsSync(meta.dialogue_entry)) {
    throw new Error(`dialogue entry not found: ${meta.dialogue_entry} (run npm run build)`);
  }
  await preflightProfile(meta, 'A');
  await preflightProfile(meta, 'B');
}

interface SpawnCapture {
  readonly child: ChildProcess;
  stdout: string;
  stderr: string;
  readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnCapture(command: string, args: readonly string[], cwd: string): SpawnCapture {
  const child = spawn(command, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  activeChildren.add(child);
  const handle: SpawnCapture = {
    child,
    stdout: '',
    stderr: '',
    done: new Promise((resolve) => {
      child.on('exit', (code, signal) => {
        activeChildren.delete(child);
        resolve({ code, signal });
      });
    }),
  };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    handle.stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    handle.stderr += chunk;
  });
  return handle;
}

function stopChildren(): void {
  for (const child of activeChildren) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    for (const child of activeChildren) {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }, KILL_GRACE_MS).unref();
}

function buildExpectations(meta: RunMeta, aFinalText: string): DialogueExpectations {
  const { aLabel, bLabel } = loadLabels(meta.run_id);
  const run = listMessages(meta.room_dir).filter((m) => m.run_id === meta.run_id);
  const question = run.find(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const answer = run.find(
    (m) => m.from === 'B' && m.to === 'A' && m.expects_reply === false && m.reply_to !== null,
  );
  const since = readFileSync(path.join(meta.out_dir, 'start.txt'), 'utf8').trim();
  return {
    runId: meta.run_id,
    aSessionId: question?.session_id ?? '',
    bSessionId: answer?.session_id ?? '',
    aLabel,
    bLabel,
    since,
    aFinalText,
    ...(question !== undefined ? { questionMid: question.mid } : {}),
    ...(answer !== undefined ? { answerMid: answer.mid } : {}),
  };
}

function verifyRun(meta: RunMeta, aFinalText: string): ReturnType<typeof verifyDialogue> {
  const exp = buildExpectations(meta, aFinalText);
  const result = verifyDialogue(meta.room_dir, exp);
  writeJson(path.join(meta.out_dir, 'expectations.json'), exp);
  writeJson(path.join(meta.out_dir, 'verify.json'), result);
  return result;
}

async function live(meta: RunMeta): Promise<number> {
  const srcBin = meta.src_bin ?? process.env['CONCLAVE_SRC_BIN'] ?? 'src';
  console.log(`[live] launching pair in ${path.join(STAND_ROOT, meta.run_id)}`);
  console.log(`[live] src bin: ${srcBin} | budget: ${meta.timeout_ms} ms | two runs spend quota`);

  const taskAText = readFileSync(path.join(meta.cwd_a, 'task.txt'), 'utf8').trim();
  const taskBText = readFileSync(path.join(meta.cwd_b, 'task.txt'), 'utf8').trim();

  // Start B first (it waits), then A. No stdout is shared between them.
  const b = spawnCapture(srcBin, ['do', '--skip-update', taskBText], meta.cwd_b);
  const a = spawnCapture(srcBin, ['do', '--skip-update', taskAText], meta.cwd_a);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    console.log('[live] budget exceeded; stopping own children');
    stopChildren();
  }, meta.timeout_ms);

  const [aResult, bResult] = await Promise.all([a.done, b.done]);
  clearTimeout(timer);

  writeFileSync(path.join(meta.out_dir, 'a.stdout.txt'), a.stdout, 'utf8');
  writeFileSync(path.join(meta.out_dir, 'a.stderr.txt'), a.stderr, 'utf8');
  writeFileSync(path.join(meta.out_dir, 'b.stdout.txt'), b.stdout, 'utf8');
  writeFileSync(path.join(meta.out_dir, 'b.stderr.txt'), b.stderr, 'utf8');
  writeJson(path.join(meta.out_dir, 'exit.json'), {
    timed_out: timedOut,
    a: { code: aResult.code, signal: aResult.signal },
    b: { code: bResult.code, signal: bResult.signal },
  });

  const result = verifyRun(meta, a.stdout);
  console.log(
    `[live] a.exit=${String(aResult.code)} b.exit=${String(bResult.code)} timed_out=${String(timedOut)}`,
  );
  console.log(`[live] verify: ${JSON.stringify({ ok: result.ok, reasons: result.reasons })}`);
  if (timedOut) {
    console.log('[live] RESULT: FAIL (budget exceeded)');
    return 1;
  }
  if (result.ok) {
    console.log('[live] RESULT: PASS (pending independent review)');
    return 0;
  }
  console.log('[live] RESULT: FAIL / INCONCLUSIVE (see out/verify.json)');
  return 1;
}

function printPlan(meta: RunMeta): void {
  const dir = path.join(STAND_ROOT, meta.run_id);
  const src = meta.src_bin ?? process.env['CONCLAVE_SRC_BIN'] ?? 'src';
  console.log('--- ARCH-003.2 dialogue stand prepared (no provider launched) ---');
  console.log(`run_id      : ${meta.run_id}`);
  console.log(`run dir     : ${dir}`);
  console.log(`room        : ${meta.room_dir}`);
  console.log(`cwd A/B     : ${meta.cwd_a} | ${meta.cwd_b}`);
  console.log(`dialogue    : ${meta.dialogue_entry}`);
  console.log(`node        : ${meta.node}`);
  console.log(`src bin     : ${src}`);
  console.log('');
  console.log('Preflight (own server only, no quota): done.');
  console.log('');
  console.log('Owner live run (spends quota on TWO runs, <= %d s):', Math.round(meta.timeout_ms / 1000));
  console.log(`  node dist/scripts/dialogue-stand.js --live --run-id ${meta.run_id}`);
  console.log('');
  console.log('Local verification (after the run):');
  console.log(`  node dist/scripts/verify-dialogue.js --room "${meta.room_dir}" --report "${path.join(meta.out_dir, 'expectations.json')}"`);
  console.log('');
  console.log('Cleanup (this run only):');
  console.log(`  node dist/scripts/dialogue-stand.js --clean --run-id ${meta.run_id}`);
}

async function main(): Promise<void> {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`dialogue-stand: ${(error as Error).message}\n`);
    process.exit(2);
    return;
  }

  if (args.clean) {
    if (args.runId === undefined) {
      process.stderr.write('dialogue-stand --clean requires --run-id <id>\n');
      process.exit(2);
      return;
    }
    const dir = path.join(STAND_ROOT, args.runId);
    if (!dir.startsWith(STAND_ROOT)) {
      process.stderr.write('dialogue-stand: refusing to remove outside the stand root\n');
      process.exit(2);
      return;
    }
    rmSync(dir, { recursive: true, force: true });
    console.log(`removed ${dir}`);
    return;
  }

  if (args.verify) {
    if (args.runId === undefined) {
      process.stderr.write('dialogue-stand --verify requires --run-id <id>\n');
      process.exit(2);
      return;
    }
    const meta = loadMeta(args.runId);
    const aStdoutFile = path.join(meta.out_dir, 'a.stdout.txt');
    const aFinalText = existsSync(aStdoutFile) ? readFileSync(aStdoutFile, 'utf8') : '';
    const result = verifyRun(meta, aFinalText);
    console.log(JSON.stringify({ ok: result.ok, reasons: result.reasons, observed: result.observed }));
    process.exit(result.ok ? 0 : 1);
    return;
  }

  const runId = args.runId ?? newRunId();
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const meta = prepareRun(runId, args.srcBin, timeoutMs);

  try {
    await preflight(meta);
  } catch (error) {
    process.stderr.write(`dialogue-stand: preflight failed: ${(error as Error).message}\n`);
    process.exit(3);
    return;
  }

  if (!args.live) {
    printPlan(meta);
    return;
  }

  const code = await live(meta);
  process.exit(code);
}

process.on('SIGINT', () => {
  stopChildren();
  process.exit(130);
});

void main();
