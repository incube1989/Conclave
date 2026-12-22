/**
 * ARCH-003.2 · D6 stand: prepare / launch / verify the two-agent dialogue.
 *
 * Lifecycle (R2):
 *   --prepare [--run-id <id>]        create a NEW stand (never overwrites)
 *   --live    --run-id <id>          LOAD a prepared stand and launch once
 *   --verify  --run-id <id>          re-check a stored result
 *   --clean   --run-id <id>          remove ONLY that run directory
 *
 * The provider launch is DISABLED by default and requires the explicit --live
 * flag (owner only); it spends quota on TWO `src do` runs. A second --live for
 * the same run_id is refused.
 *
 * Data hygiene (R3): prompts (with labels) and process stdout/stderr are built
 * and processed IN MEMORY only. On disk we keep the synthetic room, the
 * obfuscated journals and a minimal structured `evidence.json` (ids + label
 * hashes) — enough for an independent re-verification.
 *
 * Safety (R4): every operation validates the run_id and only touches a direct
 * child directory of STAND_ROOT.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyFinalResult,
  verifyDialogueExchange,
  type DialogueExpectations,
  type DialogueVerifyResult,
} from '../src/dialogue-verify.js';
import { sha256Hex } from '../src/journal.js';
import { listMessages } from '../src/room.js';
import { initializeClient, StdioClient } from '../src/stdio-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DIALOGUE_ENTRY = path.join(ROOT, 'dist', 'src', 'dialogue.js');

const STAND_ROOT =
  process.env['CONCLAVE_STAND_ROOT'] !== undefined && process.env['CONCLAVE_STAND_ROOT'].trim() !== ''
    ? path.resolve(process.env['CONCLAVE_STAND_ROOT'])
    : path.join(ROOT, '.conclave-local', '003.2');

/** Server limit for inbox.wait_ms. */
const WAIT_MS = 45_000;
/** Default overall budget for a live run. */
const DEFAULT_TIMEOUT_MS = 120_000;
/** Grace period before SIGKILL when stopping children. */
const KILL_GRACE_MS = 3_000;
/** Strict run_id: no separators, no traversal. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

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

function assertRunId(runId: string): void {
  if (!RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
    throw new Error(`invalid run_id: ${runId}`);
  }
}

/** Resolve a run directory: validated run_id, direct child of STAND_ROOT only. */
function resolveRunDir(runId: string): string {
  assertRunId(runId);
  const dir = path.join(STAND_ROOT, runId);
  if (dir === STAND_ROOT || path.dirname(dir) !== STAND_ROOT) {
    throw new Error(`refusing run dir outside the stand root: ${dir}`);
  }
  return dir;
}

function newRunId(): string {
  return `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function profileEnv(profile: Profile, meta: RunMeta): Record<string, string> {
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

/** A's role task (in memory only; carries A's fresh label). */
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
    '5) В ФИНАЛЬНОМ ответе верни РОВНО одну строку JSON (без markdown и без другого текста в этой строке):',
    '   {"question_mid":"<mid вопроса>","answer_mid":"<mid ответа>","label_a":"' + aLabel + '","label_b":"<метка из ответа>"}',
    'Если инструмент недоступен — верни строку MCP_UNAVAILABLE. Если таймаут — верни строку TIMEOUT.',
    'Не начинай новый ход для проверки почты.',
  ].join('\n');
}

/** B's role task (in memory only; carries B's fresh label, NOT A's). */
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
  const dir = resolveRunDir(runId);
  if (existsSync(dir)) {
    throw new Error(`run directory already exists: ${dir}`);
  }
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
  mkdirSync(meta.cwd_a, { recursive: true });
  mkdirSync(meta.cwd_b, { recursive: true });
  mkdirSync(meta.room_dir, { recursive: true });
  mkdirSync(meta.journal_a, { recursive: true });
  mkdirSync(meta.journal_b, { recursive: true });
  mkdirSync(meta.out_dir, { recursive: true });
  writeJson(path.join(meta.cwd_a, 'opencode.json'), opencodeConfig(meta, 'A'));
  writeJson(path.join(meta.cwd_b, 'opencode.json'), opencodeConfig(meta, 'B'));
  writeJson(path.join(dir, 'run.json'), meta);
  return meta;
}

function loadMeta(runId: string): RunMeta {
  const file = path.join(resolveRunDir(runId), 'run.json');
  if (!existsSync(file)) {
    throw new Error(`run not prepared: ${runId} (run --prepare first)`);
  }
  return JSON.parse(readFileSync(file, 'utf8')) as RunMeta;
}

function evidencePath(meta: RunMeta): string {
  return path.join(meta.out_dir, 'evidence.json');
}

function hasLiveRun(meta: RunMeta): boolean {
  return existsSync(evidencePath(meta));
}

function launchMarkerPath(meta: RunMeta): string {
  return path.join(meta.out_dir, 'live.lock');
}

/**
 * Atomically reserve the right to launch (R2.1). The marker is created with an
 * exclusive open BEFORE spawning, so two concurrent --live invocations cannot
 * both spend quota. A failed/interrupted run still leaves the marker, so a new
 * experiment requires a new run_id.
 */
function claimLaunch(meta: RunMeta, since: string): boolean {
  const marker = launchMarkerPath(meta);
  mkdirSync(path.dirname(marker), { recursive: true });
  let fd: number;
  try {
    fd = openSync(marker, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
  try {
    writeFileSync(
      fd,
      JSON.stringify({ since, pid: process.pid, claimed_at: new Date().toISOString() }) + '\n',
      'utf8',
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

async function preflightProfile(meta: RunMeta, profile: Profile): Promise<void> {
  const preflightJournal = mkdtempSync(path.join(tmpdir(), 'conclave-preflight-'));
  const client = new StdioClient({
    command: meta.node,
    args: [meta.dialogue_entry],
    env: { ...process.env, ...profileEnv(profile, meta), CONCLAVE_JOURNAL_DIR: preflightJournal },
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
    rmSync(preflightJournal, { recursive: true, force: true });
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

function buildExpectations(
  meta: RunMeta,
  since: string,
  aLabel: string,
  bLabel: string,
  aFinalStdout: string,
  aExitCode: number | null,
  bExitCode: number | null,
  budgetExceeded: boolean,
): DialogueExpectations {
  const run = listMessages(meta.room_dir).filter((m) => m.run_id === meta.run_id);
  const question = run.find(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const answer = run.find(
    (m) => m.from === 'B' && m.to === 'A' && m.expects_reply === false && m.reply_to !== null,
  );
  return {
    runId: meta.run_id,
    aSessionId: question?.session_id ?? '',
    bSessionId: answer?.session_id ?? '',
    aLabelSha256: sha256Hex(aLabel),
    bLabelSha256: sha256Hex(bLabel),
    since,
    aExitCode,
    bExitCode,
    aFinalResult: classifyFinalResult(aFinalStdout),
    budgetExceeded,
    ...(question !== undefined ? { questionMid: question.mid } : {}),
    ...(answer !== undefined ? { answerMid: answer.mid } : {}),
  };
}

function verifyRun(meta: RunMeta, expectations: DialogueExpectations): DialogueVerifyResult {
  return verifyDialogueExchange({
    roomDir: meta.room_dir,
    journalA: meta.journal_a,
    journalB: meta.journal_b,
    expectations,
  });
}

function statusExitCode(status: DialogueVerifyResult['status']): number {
  return status === 'PASS' ? 0 : status === 'FAIL' ? 1 : 3;
}

async function live(meta: RunMeta, srcBinOverride: string | undefined): Promise<number> {
  const since = new Date().toISOString();
  // Reserve the launch BEFORE spawning: atomic, so concurrent --live cannot
  // both spend quota (R2.1).
  if (!claimLaunch(meta, since)) {
    process.stderr.write(
      `dialogue-stand: run ${meta.run_id} is already launched; refusing a second paid launch (use a new run_id)\n`,
    );
    return 2;
  }
  const srcBin = srcBinOverride ?? meta.src_bin ?? process.env['CONCLAVE_SRC_BIN'] ?? 'src';
  console.log(`[live] launching pair in ${resolveRunDir(meta.run_id)}`);
  console.log(`[live] src bin: ${srcBin} | budget: ${meta.timeout_ms} ms | two runs spend quota`);

  const aLabel = randomBytes(16).toString('hex');
  const bLabel = randomBytes(16).toString('hex');
  const taskAText = taskA(meta, aLabel);
  const taskBText = taskB(meta, bLabel);

  // Start B first (it waits), then A. Tasks are passed as argv; stdout of one
  // agent is never shared with the other.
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

  const expectations = buildExpectations(
    meta,
    since,
    aLabel,
    bLabel,
    a.stdout,
    aResult.code,
    bResult.code,
    timedOut,
  );
  // Minimal structured evidence only (ids + label hashes); no prompts, no stdout.
  writeJson(evidencePath(meta), expectations);

  let result = verifyRun(meta, expectations);
  if (timedOut) {
    result = {
      ...result,
      status: 'FAIL',
      ok: false,
      reasons: [...result.reasons, 'live budget exceeded'],
    };
  }
  writeJson(path.join(meta.out_dir, 'verify.json'), result);

  console.log(
    `[live] a.exit=${String(aResult.code)} b.exit=${String(bResult.code)} timed_out=${String(timedOut)}`,
  );
  console.log(
    `[live] verify: status=${result.status} reasons=${JSON.stringify(result.reasons)} inconclusive=${JSON.stringify(result.inconclusive)}`,
  );
  console.log(
    `[live] RESULT: ${result.status === 'PASS' ? 'PASS (pending independent review)' : result.status}`,
  );
  return statusExitCode(result.status);
}

function printPlan(meta: RunMeta): void {
  const dir = resolveRunDir(meta.run_id);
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
  console.log(`  node dist/scripts/verify-dialogue.js --room "${meta.room_dir}" --journal-a "${meta.journal_a}" --journal-b "${meta.journal_b}" --report "${evidencePath(meta)}"`);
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

  try {
    if (args.clean) {
      if (args.runId === undefined) {
        process.stderr.write('dialogue-stand --clean requires --run-id <id>\n');
        process.exit(2);
        return;
      }
      const dir = resolveRunDir(args.runId);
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
      if (!hasLiveRun(meta)) {
        process.stderr.write(`dialogue-stand: no live result for ${args.runId}\n`);
        process.exit(2);
        return;
      }
      const expectations = JSON.parse(readFileSync(evidencePath(meta), 'utf8')) as DialogueExpectations;
      const result = verifyRun(meta, expectations);
      console.log(
        JSON.stringify({
          status: result.status,
          ok: result.ok,
          reasons: result.reasons,
          inconclusive: result.inconclusive,
          observed: result.observed,
        }),
      );
      process.exit(statusExitCode(result.status));
      return;
    }

    if (args.live) {
      if (args.runId === undefined) {
        process.stderr.write('dialogue-stand --live requires --run-id <id>\n');
        process.exit(2);
        return;
      }
      const meta = loadMeta(args.runId);
      const code = await live(meta, args.srcBin);
      process.exit(code);
      return;
    }

    // Default: --prepare (or bare invocation) creates a NEW stand.
    const runId = args.runId ?? newRunId();
    const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const meta = prepareRun(runId, args.srcBin, timeoutMs);
    await preflight(meta);
    printPlan(meta);
  } catch (error) {
    process.stderr.write(`dialogue-stand: ${(error as Error).message}\n`);
    process.exit(3);
  }
}

process.on('SIGINT', () => {
  stopChildren();
  process.exit(130);
});

void main();
