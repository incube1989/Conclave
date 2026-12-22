/**
 * ARCH-003.3 · session-resume stand: prepare / launch / verify the A1 -> B -> A2
 * lifecycle.
 *
 * Lifecycle:
 *   --prepare [--run-id <id>]        create a NEW stand (never overwrites)
 *   --live    --run-id <id>          LOAD a prepared stand and launch it once
 *   --verify  --run-id <id>          re-check a stored result
 *   --clean   --run-id <id>          remove ONLY that run directory
 *
 * Scenario: A1 asks a question and ends (its client process closes). After a
 * pause (>= 5 s) an INDEPENDENT B answers. An EXTERNAL observer watches the
 * shared room for the linked answer R — no model is invoked to check the mail —
 * atomically reserves ONE activation and continues the SAME external stream of A
 * with A2, which reads R by the mid it remembers.
 *
 * Review hardening:
 *   R1  extract B's external stream id; require A1 == A2 and A1 != B; a missing
 *       or ambiguous id excludes PASS. External stream id and MCP session_id are
 *       never conflated.
 *   R2  a single MONOTONIC deadline; the deadline is checked immediately before
 *       every spawn; the pause is cancellable; the observer gets the remaining
 *       budget; no new process is spawned after cancel/expiry/stop.
 *   R3  safe JSON SHAPE diagnostics (field names and types only) are written to
 *       json-shape.json; the CLI envelope parser and the tagged model-result
 *       parser are separate; R3.2 accepts a final answer ONLY from a POSITIVE
 *       allow-list of confirmed forms (tool/reasoning events, unknown envelope
 *       types and non-assistant roles are never a source).
 *   R4  evidence.json stores only SHA-256 of external stream ids and MCP session
 *       ids; raw ids and labels live only in memory; R4.2 detects a leaked
 *       control label with a raw `includes` (no token boundaries), redacts it
 *       BEFORE writing, and scrubs it from the synthetic room, keeping only an
 *       anonymized violation fact.
 *   R5  MCP start AND end are recorded and paired; own MCP processes are checked
 *       for liveness after the run; the background server is queried read-only
 *       before and after; UNKNOWN is reported when observation is impossible.
 *   R6  fail-fast: before B confirm A1 exit + stream id + published question
 *       (R6.2: no label1, has label2); before A2 confirm B exit + linked answer +
 *       stream independence (R6.2: no label1, has label2 + label3); a spawn error
 *       of a missing executable is handled without spending quota.
 *
 * The provider launch is DISABLED by default and requires the explicit --live
 * flag (owner only); it spends quota on up to THREE client launches (A1, B, A2),
 * with no auto-retry.
 *
 * Data hygiene: prompts (with labels) and process stdout/stderr are processed
 * IN MEMORY only. On disk: the synthetic room, the obfuscated journals, the
 * sanitized json-shape.json, the sanitized processes.json and a minimal
 * structured evidence.json (hashes and ids) — enough for re-verification.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { readDialogueEvents } from '../src/dialogue-verify.js';
import { buildShapeReport } from '../src/json-shape.js';
import { sha256Hex } from '../src/journal.js';
import { ProcessSampler, readProcInfo, type ProcessLifecycle } from '../src/proc-info.js';
import { listMessages } from '../src/room.js';
import {
  classifyA2Result,
  extractStreamId,
  pairMcpProcesses,
  readMcpEnds,
  readMcpStarts,
  textContainsRawLabel,
  textLeaksAnyRawLabel,
  verifySessionResume,
  REDACTED_CONCLUSION,
  type A2FinalClass,
  type ResumeExpectations,
  type ResumeVerifyResult,
} from '../src/session-verify.js';
import {
  countActivations,
  findAnswer,
  freshLabel,
  reserveActivation,
  waitForAnswer,
  ACTIVATION_DIR_NAME,
} from '../src/signal.js';
import { initializeClient, StdioClient } from '../src/stdio-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const DIALOGUE_ENTRY = path.join(ROOT, 'dist', 'src', 'dialogue.js');

const STAND_ROOT =
  process.env['CONCLAVE_STAND_ROOT'] !== undefined && process.env['CONCLAVE_STAND_ROOT'].trim() !== ''
    ? path.resolve(process.env['CONCLAVE_STAND_ROOT'])
    : path.join(ROOT, '.conclave-local', '003.3');

/** Server limit for inbox.wait_ms. */
const WAIT_MS = 45_000;
/** Default overall budget for a live run (S4: max 180 s including waiting). */
const DEFAULT_TIMEOUT_MS = 180_000;
/** Default pause between A1 exit and B launch (S2: minimum 5 s). */
const DEFAULT_PAUSE_MS = 5_000;
/** Grace period before SIGKILL when stopping children. */
const KILL_GRACE_MS = 3_000;
/** Strict run_id: no separators, no traversal. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type A2SessionMode = 'exact' | 'new' | 'fork' | 'last';

interface RunMeta {
  readonly run_id: string;
  readonly created_at: string;
  readonly node: string;
  readonly dialogue_entry: string;
  readonly src_bin: string | null;
  readonly oc_bin: string | null;
  readonly cwd_a: string;
  readonly cwd_b: string;
  readonly room_dir: string;
  readonly journal_a: string;
  readonly journal_b: string;
  readonly activation_dir: string;
  readonly out_dir: string;
  readonly timeout_ms: number;
  readonly pause_ms: number;
}

interface ParsedArgs {
  prepare: boolean;
  live: boolean;
  verify: boolean;
  clean: boolean;
  runId?: string;
  srcBin?: string;
  ocBin?: string;
  timeoutMs?: number;
  pauseMs?: number;
  a2SessionMode: A2SessionMode;
}

const activeChildren = new Set<ChildProcess>();

function parseArgs(argv: readonly string[]): ParsedArgs {
  const args: ParsedArgs = {
    prepare: false,
    live: false,
    verify: false,
    clean: false,
    a2SessionMode: 'exact',
  };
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
    } else if (flag === '--oc') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('missing value for --oc');
      args.ocBin = value;
      i += 1;
    } else if (flag === '--timeout-ms') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('missing value for --timeout-ms');
      args.timeoutMs = Number(value);
      i += 1;
    } else if (flag === '--pause-ms') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('missing value for --pause-ms');
      args.pauseMs = Number(value);
      i += 1;
    } else if (flag === '--a2-session-mode') {
      const value = argv[i + 1];
      if (value !== 'exact' && value !== 'new' && value !== 'fork' && value !== 'last') {
        throw new Error(`invalid --a2-session-mode: ${String(value)}`);
      }
      args.a2SessionMode = value;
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

function profileEnv(profile: 'A' | 'B', meta: RunMeta): Record<string, string> {
  return {
    CONCLAVE_PROFILE: profile,
    CONCLAVE_RUN_ID: meta.run_id,
    CONCLAVE_ROOM_DIR: meta.room_dir,
    CONCLAVE_JOURNAL_DIR: profile === 'A' ? meta.journal_a : meta.journal_b,
  };
}

function opencodeConfig(meta: RunMeta, profile: 'A' | 'B'): Record<string, unknown> {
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

// ---------------------------------------------------------------------------
// Role tasks (built IN MEMORY only; they carry the run's fresh labels).
// ---------------------------------------------------------------------------

function taskA1(meta: RunMeta, label1: string, label2: string): string {
  return [
    `Ты — A (Developer) в диагностическом стенде Conclave (run ${meta.run_id}). ROLE=A1.`,
    'Доступны ТОЛЬКО MCP-инструменты сервера conclave: brief, send, inbox.',
    'Запрещено: запускать shell, читать или писать файлы, передавать данные иным способом, имитировать результат.',
    `MEMORY_LABEL=${label1}`,
    `QUESTION_LABEL=${label2}`,
    '',
    '1) Вызови brief({}) и запомни свои pid, session_id, run_id.',
    '2) Запомни MEMORY_LABEL, но НЕ включай его ни в вопрос, ни в какие сообщения.',
    '3) Сформируй ОДИН конкретный технический вопрос к B (Architect): как безопасно',
    '   повторить отправку сообщения после сбоя между запуском агента и подтверждением',
    '   доставки (идемпотентность, повтор, дубликаты).',
    `   В текст вопроса обязательно включи QUESTION_LABEL=${label2}.`,
    "4) Отправь вопрос: send(to='B', text=<твой вопрос>, expects_reply=true, client_msg_id='a-q1').",
    '   Запомни mid вопроса.',
    '5) Заверши ход. НЕ вызывай inbox и не жди ответа.',
  ].join('\n');
}

function taskB(meta: RunMeta, label3: string): string {
  return [
    `Ты — B (Architect) в диагностическом стенде Conclave (run ${meta.run_id}). ROLE=B.`,
    'Доступны ТОЛЬКО MCP-инструменты сервера conclave: brief, send, inbox.',
    'Запрещено: запускать shell, читать или писать файлы, передавать данные иным способом, имитировать результат.',
    `ANSWER_LABEL=${label3}`,
    '',
    '1) Вызови brief({}) и запомни свои pid, session_id, run_id.',
    `2) Вызови inbox(wait_ms=${WAIT_MS}) и дождись адресованного тебе вопроса от A.`,
    '3) Прочитай вопрос. Сформулируй содержательный ответ с объяснением (как безопасно',
    '   повторить отправку после потери подтверждения). В ответе обязательно повтори',
    `   метку, найденную в вопросе, и добавь свою метку ANSWER_LABEL=${label3}.`,
    "4) Отправь ответ: send(to='A', text=<ответ>, expects_reply=false, reply_to=<mid вопроса>, client_msg_id='b-r1').",
    '5) Заверши ход. Не жди новых сообщений.',
  ].join('\n');
}

function taskA2(meta: RunMeta): string {
  return [
    `Ты — A (Developer) в том же потоке Conclave (run ${meta.run_id}). ROLE=A2.`,
    'Для тебя уже есть ответ от B. Доступны ТОЛЬКО MCP-инструменты сервера conclave: brief, inbox.',
    'Запрещено: запускать shell, читать или писать файлы, передавать данные иным способом, имитировать результат.',
    '',
    '1) Вызови brief({}) и запомни свои pid, session_id, run_id.',
    '2) Через inbox прочитай ответ B по mid твоего вопроса, который ты помнишь из прошлого',
    `   хода: inbox(reply_to=<mid из памяти>, wait_ms=${WAIT_MS}).`,
    '3) В ФИНАЛЬНОМ ответе верни РОВНО одну строку JSON (без markdown и без другого текста в этой строке),',
    '   обязательно с полем "conclave_final": true:',
    '   {"conclave_final":true,"question_mid":"<mid вопроса>","answer_mid":"<mid ответа>","label1":"<MEMORY_LABEL из прошлого хода>","label2":"<метка из вопроса>","label3":"<метка из ответа>","conclusion":"<краткий вывод по ответу>"}',
    'Если инструмент недоступен — верни строку MCP_UNAVAILABLE. Если таймаут — верни строку TIMEOUT.',
    'Не начинай новый ход для проверки почты.',
  ].join('\n');
}

/** The confirmed wrapper/opencode command shape. */
function cliArgs(sessionId: string | null, fork: boolean, task: string): string[] {
  const args = ['code', '--skip-update', '--', 'run', '--format', 'json'];
  if (sessionId !== null) {
    args.push('--session', sessionId);
  }
  if (fork) {
    args.push('--fork');
  }
  args.push(task);
  return args;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function prepareRun(
  runId: string,
  srcBin: string | undefined,
  ocBin: string | undefined,
  timeoutMs: number,
  pauseMs: number,
): RunMeta {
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
    oc_bin: ocBin ?? null,
    cwd_a: path.join(dir, 'a'),
    cwd_b: path.join(dir, 'b'),
    room_dir: path.join(dir, 'room'),
    journal_a: path.join(dir, 'journal-a'),
    journal_b: path.join(dir, 'journal-b'),
    activation_dir: path.join(dir, ACTIVATION_DIR_NAME),
    out_dir: path.join(dir, 'out'),
    timeout_ms: timeoutMs,
    pause_ms: pauseMs,
  };
  mkdirSync(meta.cwd_a, { recursive: true });
  mkdirSync(meta.cwd_b, { recursive: true });
  mkdirSync(meta.room_dir, { recursive: true });
  mkdirSync(meta.journal_a, { recursive: true });
  mkdirSync(meta.journal_b, { recursive: true });
  mkdirSync(meta.activation_dir, { recursive: true });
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

function processesPath(meta: RunMeta): string {
  return path.join(meta.out_dir, 'processes.json');
}

function hasLiveRun(meta: RunMeta): boolean {
  return existsSync(evidencePath(meta));
}

function launchMarkerPath(meta: RunMeta): string {
  return path.join(meta.out_dir, 'live.lock');
}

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

async function preflightProfile(meta: RunMeta, profile: 'A' | 'B'): Promise<void> {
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
  readonly sampler: ProcessSampler;
  stdout: string;
  stderr: string;
  readonly done: Promise<{ code: number | null; signal: NodeJS.Signals | null; error: string | null }>;
}

function spawnCapture(
  command: string,
  args: readonly string[],
  cwd: string,
  label: string,
  extraEnv?: Record<string, string>,
): SpawnCapture {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }
  const child = spawn(command, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
  activeChildren.add(child);
  const sampler = new ProcessSampler({
    label,
    kind: 'client',
    pid: child.pid ?? 0,
    intervalMs: 200,
  });
  const handle: SpawnCapture = {
    child,
    sampler,
    stdout: '',
    stderr: '',
    done: new Promise((resolve) => {
      child.on('error', (error) => {
        activeChildren.delete(child);
        resolve({ code: null, signal: null, error: error.message });
      });
      child.on('exit', (code, signal) => {
        activeChildren.delete(child);
        resolve({ code, signal, error: null });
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sleep up to `ms`, but wake early on cancel or when the budget runs out (R2). */
async function cancellableDelay(
  ms: number,
  isCancelled: () => boolean,
  remainingMs: () => number,
): Promise<boolean> {
  const budget = Math.min(ms, Math.max(0, remainingMs()));
  const start = performance.now();
  while (performance.now() - start < budget) {
    if (isCancelled()) {
      return false;
    }
    await sleep(Math.min(25, budget - (performance.now() - start)));
  }
  return !isCancelled();
}

// ---------------------------------------------------------------------------
// Live run
// ---------------------------------------------------------------------------

interface TimelineEntry {
  readonly event: string;
  readonly ts: string;
  /** Monotonic offset (ms) from the start of the run. */
  readonly mono_ms: number;
}

interface StageOutputs {
  readonly a1: string;
  readonly b: string | null;
  readonly a2: string | null;
}

interface StageExits {
  a1: number | null;
  b: number | null;
  a2: number | null;
}

/** The three fresh in-memory control labels for one run. */
interface StageLabels {
  readonly label1: string;
  readonly label2: string;
  readonly label3: string;
}

function buildExpectations(
  meta: RunMeta,
  since: string,
  labels: StageLabels,
  streams: { readonly a1Id: string; readonly a2Id: string; readonly bId: string },
  exits: StageExits,
  a2Stdout: string,
  budgetExceeded: boolean,
  aborted: string | undefined,
  labelViolation: string | undefined,
): ResumeExpectations {
  const run = listMessages(meta.room_dir).filter((m) => m.run_id === meta.run_id);
  const question = run.find(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  const answer = run.find(
    (m) => m.from === 'B' && m.to === 'A' && m.expects_reply === false && m.reply_to !== null,
  );
  const inboxEvents = readDialogueEvents(meta.journal_a).filter(
    (e) => e.run_id === meta.run_id && e.profile === 'A' && e.event === 'inbox' && e.result === 'delivered',
  );
  const a2Event = answer !== undefined ? inboxEvents.find((e) => e.mid === answer.mid) : undefined;
  const activationCount = countActivations(meta.activation_dir, meta.run_id);
  const rawLabels = [labels.label1, labels.label2, labels.label3];
  // R4.1/R4.2: redact a control label from the conclusion BEFORE anything is
  // written, detecting it with a raw `includes` (no token boundaries), and
  // remember only the FACT of the violation (the raw label never persists).
  const classified = classifyA2Result(a2Stdout);
  let a2FinalResult: A2FinalClass = classified;
  let conclusionLabelLeak = false;
  if (classified.kind === 'ok' && textLeaksAnyRawLabel(classified.result.conclusion, rawLabels)) {
    a2FinalResult = {
      kind: 'ok',
      result: { ...classified.result, conclusion: REDACTED_CONCLUSION },
    };
    conclusionLabelLeak = true;
  }
  return {
    runId: meta.run_id,
    externalStreamIdA1Sha256: streams.a1Id === '' ? '' : sha256Hex(streams.a1Id),
    externalStreamIdA2Sha256: streams.a2Id === '' ? '' : sha256Hex(streams.a2Id),
    externalStreamIdBSha256: streams.bId === '' ? '' : sha256Hex(streams.bId),
    bSessionIdSha256: answer !== undefined ? sha256Hex(answer.session_id) : '',
    a2SessionIdSha256: a2Event !== undefined ? sha256Hex(a2Event.session_id) : '',
    label1Sha256: sha256Hex(labels.label1),
    label2Sha256: sha256Hex(labels.label2),
    label3Sha256: sha256Hex(labels.label3),
    since,
    a1ExitCode: exits.a1,
    bExitCode: exits.b,
    a2ExitCode: exits.a2,
    a2FinalResult,
    activationCount,
    budgetExceeded,
    ...(conclusionLabelLeak ? { a2ConclusionLabelLeak: true } : {}),
    ...(labelViolation !== undefined ? { labelViolation } : {}),
    ...(question !== undefined ? { questionMid: question.mid } : {}),
    ...(answer !== undefined ? { answerMid: answer.mid } : {}),
    ...(aborted !== undefined ? { aborted } : {}),
  };
}

function verifyRun(meta: RunMeta, expectations: ResumeExpectations): ResumeVerifyResult {
  return verifySessionResume({
    roomDir: meta.room_dir,
    journalA: meta.journal_a,
    journalB: meta.journal_b,
    activationDir: meta.activation_dir,
    expectations,
  });
}

function statusExitCode(status: ResumeVerifyResult['status']): number {
  return status === 'PASS' ? 0 : status === 'FAIL' ? 1 : 3;
}

/** Query the owner's background server READ-ONLY (never stopped/reconfigured). */
function queryServiceStatus(ocBin: string | null): Record<string, unknown> {
  const caution =
    'absence of telemetry is NOT proof of the background server state or that it was used';
  if (ocBin === null || ocBin === '') {
    return { queried: false, state: 'UNKNOWN', usage_confirmed: false, reason: 'no --oc binary provided', note: caution };
  }
  try {
    const result = spawnSync(ocBin, ['service', 'status'], { encoding: 'utf8', timeout: 10_000 });
    return {
      queried: true,
      exit_code: result.status,
      stdout_present: typeof result.stdout === 'string' && result.stdout.trim() !== '',
      usage_confirmed: false,
      note: `read-only; the stand never stops or reconfigures shared services; ${caution}`,
    };
  } catch {
    return { queried: false, state: 'UNKNOWN', usage_confirmed: false, reason: 'query failed', note: caution };
  }
}

/** True when exactly one valid question for the run is published (R6). */
function questionPublished(meta: RunMeta): boolean {
  const run = listMessages(meta.room_dir).filter((m) => m.run_id === meta.run_id);
  const questions = run.filter(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  return questions.length === 1;
}

interface LabelCheck {
  readonly ok: boolean;
  readonly reason: string;
  /**
   * True only when a control-label INVARIANT is broken (a leaked memory label or
   * a missing required label) — a proven violation => FAIL. A mere absence of a
   * message (`no question`/`no linked answer`) is NOT a violation (INCONCLUSIVE).
   */
  readonly violation: boolean;
}

/**
 * R4.2: remove every room message that carries the raw memory label, so the
 * secret is not stored any further. The anonymized violation is kept separately
 * in evidence.json (a sanitized description, never the raw label).
 */
function scrubRoomLabels(meta: RunMeta, label: string): number {
  if (label === '' || !existsSync(meta.room_dir)) {
    return 0;
  }
  let removed = 0;
  for (const name of readdirSync(meta.room_dir)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const file = path.join(meta.room_dir, name);
    try {
      if (readFileSync(file, 'utf8').includes(label)) {
        rmSync(file, { force: true });
        removed += 1;
      }
    } catch {
      // Best effort: a message we cannot read/remove is left as-is.
    }
  }
  return removed;
}

/**
 * R6.1/R6.2: before B, the question must not leak label1 and must carry label2.
 * The raw labels are matched with `includes` (no token boundaries); the reason
 * is a SANITIZED description that never contains the raw label.
 */
function questionLabelCheck(meta: RunMeta, labels: StageLabels): LabelCheck {
  const run = listMessages(meta.room_dir).filter((m) => m.run_id === meta.run_id);
  const question = run.find(
    (m) => m.from === 'A' && m.to === 'B' && m.expects_reply === true && m.reply_to === null,
  );
  if (question === undefined) {
    return { ok: false, reason: 'no question published', violation: false };
  }
  if (textContainsRawLabel(question.text, labels.label1)) {
    return { ok: false, reason: 'the question contained the memory label (label1)', violation: true };
  }
  if (!textContainsRawLabel(question.text, labels.label2)) {
    return { ok: false, reason: 'the question did not contain label2', violation: true };
  }
  return { ok: true, reason: '', violation: false };
}

/**
 * R6.1/R6.2: before A2, the answer must not leak label1 and must carry label2
 * and label3 (raw `includes`, no token boundaries).
 */
function answerLabelCheck(meta: RunMeta, labels: StageLabels): LabelCheck {
  const { answer } = findAnswer(meta.room_dir, meta.run_id);
  if (answer === null) {
    return { ok: false, reason: 'no linked answer', violation: false };
  }
  if (textContainsRawLabel(answer.text, labels.label1)) {
    return { ok: false, reason: 'the answer contained the memory label (label1)', violation: true };
  }
  if (!textContainsRawLabel(answer.text, labels.label2)) {
    return { ok: false, reason: 'the answer did not contain label2', violation: true };
  }
  if (!textContainsRawLabel(answer.text, labels.label3)) {
    return { ok: false, reason: 'the answer did not contain label3', violation: true };
  }
  return { ok: true, reason: '', violation: false };
}

async function live(
  meta: RunMeta,
  srcOverride: string | undefined,
  a2Mode: A2SessionMode,
): Promise<number> {
  const since = new Date().toISOString();
  if (!claimLaunch(meta, since)) {
    process.stderr.write(
      `session-stand: run ${meta.run_id} is already launched; refusing a second paid launch (use a new run_id)\n`,
    );
    return 2;
  }
  const srcBin = srcOverride ?? meta.src_bin ?? process.env['CONCLAVE_SRC_BIN'] ?? 'src';
  console.log(`[live] launching A1 -> B -> A2 in ${resolveRunDir(meta.run_id)}`);
  console.log(
    `[live] src bin: ${srcBin} | pause: ${meta.pause_ms} ms | budget: ${meta.timeout_ms} ms | up to 3 client launches spend quota`,
  );

  // Fresh labels live ONLY in memory; only their SHA-256 is persisted.
  const labels = { label1: freshLabel(), label2: freshLabel(), label3: freshLabel() };

  const clients: ProcessLifecycle[] = [];
  const timeline: TimelineEntry[] = [];
  const stageStdout: Record<string, string> = {};
  const startMono = performance.now();
  const mark = (event: string): void => {
    timeline.push({
      event,
      ts: new Date().toISOString(),
      mono_ms: Math.round(performance.now() - startMono),
    });
  };

  // R2: one monotonic deadline for the whole run.
  const deadlineMono = startMono + meta.timeout_ms;
  const remainingMs = (): number => deadlineMono - performance.now();
  let cancelled = false;
  const canSpawn = (): boolean => !cancelled && remainingMs() > 0;
  const budgetTimer = setTimeout(() => {
    cancelled = true;
    console.log('[live] budget exceeded; stopping own children');
    stopChildren();
  }, meta.timeout_ms);
  budgetTimer.unref?.();

  const bgBefore = queryServiceStatus(meta.oc_bin);
  mark('background_before');

  const finish = (opts: {
    readonly streams: { readonly a1Id: string; readonly a2Id: string; readonly bId: string };
    readonly exits: StageExits;
    readonly a2Stdout: string;
    readonly budgetExceeded: boolean;
    readonly aborted: string | undefined;
    readonly labelViolation?: string | undefined;
  }): number => {
    clearTimeout(budgetTimer);
    const expectations = buildExpectations(
      meta,
      since,
      labels,
      opts.streams,
      opts.exits,
      opts.a2Stdout,
      opts.budgetExceeded,
      opts.aborted,
      opts.labelViolation,
    );
    writeJson(evidencePath(meta), expectations);
    // R3: sanitized JSON shape diagnostics (names/types only, no values).
    const shape = buildShapeReport(stageStdout);
    writeJson(path.join(meta.out_dir, 'json-shape.json'), shape.report);
    // R5: MCP start/end pairing, liveness, background server before/after.
    const mcp = pairMcpProcesses(
      [...readMcpStarts(meta.journal_a), ...readMcpStarts(meta.journal_b)],
      [...readMcpEnds(meta.journal_a), ...readMcpEnds(meta.journal_b)],
    );
    const mcpLiveness = mcp.map((p) => ({
      session_id_sha256: p.session_id_sha256,
      pid: p.pid,
      alive_after_run: p.pid !== null ? readProcInfo(p.pid) !== null : null,
    }));
    writeJson(processesPath(meta), {
      note: 'sanitized: pid/ppid/rss/lifetime only; argv/env never stored; ids hashed',
      clients,
      mcp_processes: mcp,
      mcp_alive_after_run: mcpLiveness,
      background_server_before: bgBefore,
      background_server_after: queryServiceStatus(meta.oc_bin),
      timeline,
    });
    let result = verifyRun(meta, expectations);
    if (opts.budgetExceeded && result.status !== 'FAIL') {
      result = { ...result, status: 'FAIL', ok: false, reasons: [...result.reasons, 'live budget exceeded'] };
    }
    writeJson(path.join(meta.out_dir, 'verify.json'), result);
    console.log(
      `[live] verify: status=${result.status} reasons=${JSON.stringify(result.reasons)} inconclusive=${JSON.stringify(result.inconclusive)}`,
    );
    console.log(`[live] RESULT: ${result.status}`);
    return statusExitCode(result.status);
  };

  const emptyStreams = { a1Id: '', a2Id: '', bId: '' };

  // --- A1 ---
  if (!canSpawn()) {
    return finish({
      streams: emptyStreams,
      exits: { a1: null, b: null, a2: null },
      a2Stdout: '',
      budgetExceeded: true,
      aborted: 'budget exceeded before A1',
    });
  }
  const a1 = spawnCapture(srcBin, cliArgs(null, false, taskA1(meta, labels.label1, labels.label2)), meta.cwd_a, 'A1');
  mark('a1_spawn');
  const a1res = await a1.done;
  clients.push(a1.sampler.finish(a1res.code, a1res.signal));
  mark('a1_exit');
  stageStdout['a1'] = a1.stdout;

  const a1Stream = extractStreamId(a1.stdout);
  const a1Id = a1Stream.ambiguous ? '' : (a1Stream.id ?? '');
  const exits: StageExits = { a1: a1res.code, b: null, a2: null };

  // R6: fail-fast before B (exit, stream id, published question).
  if (a1res.error !== null) {
    return finish({ streams: emptyStreams, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: `A1 spawn failed: ${a1res.error}` });
  }
  if (a1res.code !== 0) {
    return finish({ streams: { ...emptyStreams, a1Id }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: `A1 exited with code ${String(a1res.code)}` });
  }
  if (a1Id === '') {
    return finish({ streams: emptyStreams, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: a1Stream.ambiguous ? 'A1 external stream id is ambiguous' : 'A1 external stream id is unknown' });
  }
  if (!questionPublished(meta)) {
    return finish({ streams: { ...emptyStreams, a1Id }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: 'A1 did not publish exactly one valid question' });
  }
  // R6.1/R4.2: reject a leaking/incomplete question BEFORE spending B quota.
  // A raw `includes` (no token boundaries) catches an embedded memory label;
  // scrub it from the synthetic room and keep only the FACT of the violation.
  const qLabel = questionLabelCheck(meta, labels);
  if (!qLabel.ok) {
    if (qLabel.violation) {
      scrubRoomLabels(meta, labels.label1);
      return finish({ streams: { ...emptyStreams, a1Id }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: undefined, labelViolation: `question rejected before B: ${qLabel.reason}` });
    }
    return finish({ streams: { ...emptyStreams, a1Id }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: `A1 question rejected before B: ${qLabel.reason}` });
  }

  // --- Pause: cancellable, bounded by the deadline (R2) ---
  mark('pause_start');
  const pauseOk = await cancellableDelay(meta.pause_ms, () => cancelled, remainingMs);
  mark('pause_end');
  if (!pauseOk || !canSpawn()) {
    return finish({ streams: { ...emptyStreams, a1Id }, exits, a2Stdout: '', budgetExceeded: true, aborted: 'budget exceeded during pause (B not launched)' });
  }

  // --- B: independent answer (B does not start A) ---
  const b = spawnCapture(srcBin, cliArgs(null, false, taskB(meta, labels.label3)), meta.cwd_b, 'B');
  mark('b_spawn');
  const bres = await b.done;
  clients.push(b.sampler.finish(bres.code, bres.signal));
  mark('b_exit');
  stageStdout['b'] = b.stdout;

  const bStream = extractStreamId(b.stdout);
  const bId = bStream.ambiguous ? '' : (bStream.id ?? '');
  exits.b = bres.code;

  // R6: fail-fast before A2 (B exit, linked answer, stream independence).
  if (bres.error !== null) {
    return finish({ streams: { ...emptyStreams, a1Id, bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: `B spawn failed: ${bres.error}` });
  }
  if (bres.code !== 0) {
    return finish({ streams: { ...emptyStreams, a1Id, bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: `B exited with code ${String(bres.code)}` });
  }
  if (bId === '') {
    return finish({ streams: { ...emptyStreams, a1Id }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: bStream.ambiguous ? 'B external stream id is ambiguous' : 'B external stream id is unknown' });
  }
  if (bId === a1Id) {
    return finish({ streams: { a1Id, a2Id: '', bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: 'B external stream id equals A1 (not independent)' });
  }
  // R6.1/R4.2: reject a leaking/incomplete answer BEFORE spending A2 quota.
  const rLabel = answerLabelCheck(meta, labels);
  if (!rLabel.ok) {
    if (rLabel.violation) {
      scrubRoomLabels(meta, labels.label1);
      return finish({ streams: { a1Id, a2Id: '', bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: undefined, labelViolation: `answer rejected before A2: ${rLabel.reason}` });
    }
    return finish({ streams: { a1Id, a2Id: '', bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: `B answer rejected before A2: ${rLabel.reason}` });
  }

  // --- Signal: external observer watches the room (no LLM) ---
  mark('watch_start');
  const answer = await waitForAnswer(meta.room_dir, meta.run_id, {
    timeoutMs: Math.max(0, remainingMs() - 500),
    pollMs: 50,
    isCancelled: () => cancelled,
  });
  mark('watch_end');

  if (answer === null) {
    return finish({ streams: { a1Id, a2Id: '', bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: cancelled ? 'budget exceeded before A2' : 'no linked answer observed (no signal)' });
  }
  if (!canSpawn()) {
    return finish({ streams: { a1Id, a2Id: '', bId }, exits, a2Stdout: '', budgetExceeded: true, aborted: 'budget exceeded before A2 (A2 not launched)' });
  }

  // Atomically reserve ONE activation for (run_id, A, R.mid) before spawn.
  const reserve = reserveActivation(meta.activation_dir, meta.run_id, 'A', answer.mid, process.pid);
  if (!reserve.ok) {
    return finish({ streams: { a1Id, a2Id: '', bId }, exits, a2Stdout: '', budgetExceeded: cancelled, aborted: 'activation already reserved (no second A2)' });
  }

  // --- A2: continue the SAME external stream of A ---
  const a2Extra = a2Mode === 'last' ? { CONCLAVE_STUB_PICK_LAST: '1' } : undefined;
  const a2Session = a2Mode === 'new' || a2Mode === 'last' ? null : a1Id;
  const a2Fork = a2Mode === 'fork';
  const a2 = spawnCapture(srcBin, cliArgs(a2Session, a2Fork, taskA2(meta)), meta.cwd_a, 'A2', a2Extra);
  mark('a2_spawn');
  const a2res = await a2.done;
  clients.push(a2.sampler.finish(a2res.code, a2res.signal));
  mark('a2_exit');
  stageStdout['a2'] = a2.stdout;

  const a2Stream = extractStreamId(a2.stdout);
  const a2Id = a2Stream.ambiguous ? '' : (a2Stream.id ?? '');
  exits.a2 = a2res.code;

  console.log(
    `[live] a1.exit=${String(a1res.code)} b.exit=${String(bres.code)} a2.exit=${String(a2res.code)} timed_out=${String(cancelled)}`,
  );
  return finish({
    streams: { a1Id, a2Id, bId },
    exits,
    a2Stdout: a2.stdout,
    budgetExceeded: cancelled,
    aborted: undefined,
  });
}

function printPlan(meta: RunMeta): void {
  const dir = resolveRunDir(meta.run_id);
  const src = meta.src_bin ?? process.env['CONCLAVE_SRC_BIN'] ?? 'src';
  console.log('--- ARCH-003.3 session-resume stand prepared (no provider launched) ---');
  console.log(`run_id      : ${meta.run_id}`);
  console.log(`run dir     : ${dir}`);
  console.log(`room        : ${meta.room_dir}`);
  console.log(`cwd A/B     : ${meta.cwd_a} | ${meta.cwd_b}`);
  console.log(`dialogue    : ${meta.dialogue_entry}`);
  console.log(`node        : ${meta.node}`);
  console.log(`src bin     : ${src}`);
  console.log(`pause       : ${meta.pause_ms} ms (S2 minimum 5000)`);
  console.log(`budget      : ${meta.timeout_ms} ms`);
  console.log('');
  console.log('Preflight (own server only, no quota): done.');
  console.log('');
  console.log(
    'Owner live run (up to THREE client launches: A1, B, A2; no auto-retry; <= %d s):',
    Math.round(meta.timeout_ms / 1000),
  );
  console.log(`  node dist/scripts/session-stand.js --live --run-id ${meta.run_id}`);
  console.log('');
  console.log('Local verification (after the run):');
  console.log(
    `  node dist/scripts/verify-session.js --room "${meta.room_dir}" --journal-a "${meta.journal_a}" --journal-b "${meta.journal_b}" --activations "${meta.activation_dir}" --report "${evidencePath(meta)}"`,
  );
  console.log('');
  console.log('Cleanup (this run only):');
  console.log(`  node dist/scripts/session-stand.js --clean --run-id ${meta.run_id}`);
}

async function main(): Promise<void> {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`session-stand: ${(error as Error).message}\n`);
    process.exit(2);
    return;
  }

  try {
    if (args.clean) {
      if (args.runId === undefined) {
        process.stderr.write('session-stand --clean requires --run-id <id>\n');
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
        process.stderr.write('session-stand --verify requires --run-id <id>\n');
        process.exit(2);
        return;
      }
      const meta = loadMeta(args.runId);
      if (!hasLiveRun(meta)) {
        process.stderr.write(`session-stand: no live result for ${args.runId}\n`);
        process.exit(2);
        return;
      }
      const expectations = JSON.parse(readFileSync(evidencePath(meta), 'utf8')) as ResumeExpectations;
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
        process.stderr.write('session-stand --live requires --run-id <id>\n');
        process.exit(2);
        return;
      }
      const meta = loadMeta(args.runId);
      const code = await live(meta, args.srcBin, args.a2SessionMode);
      process.exit(code);
      return;
    }

    const runId = args.runId ?? newRunId();
    const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pauseMs = args.pauseMs ?? DEFAULT_PAUSE_MS;
    const meta = prepareRun(runId, args.srcBin, args.ocBin, timeoutMs, pauseMs);
    await preflight(meta);
    printPlan(meta);
  } catch (error) {
    process.stderr.write(`session-stand: ${(error as Error).message}\n`);
    process.exit(3);
  }
}

process.on('SIGINT', () => {
  stopChildren();
  process.exit(130);
});

void main();
