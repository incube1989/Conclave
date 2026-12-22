/**
 * ARCH-003.3 · process lifecycle diagnostics (sanitized).
 *
 * The session-resume stand owns the client processes it spawns and must record
 * their lifecycle WITHOUT ever storing prompts or secrets. This module reads
 * only numeric facts about a process — PID, PPID and RSS — and aggregates them
 * over time. Argument vectors (which carry the task text and labels) are never
 * read or stored.
 *
 * `ps` is used instead of a native binding on purpose: no dependency, works on
 * macOS (primary stand) and Linux. When a process is gone, the read returns
 * null and the sampler keeps the last known value.
 *
 * This is diagnostics for a spike, not a production supervisor.
 */
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

/** Numeric facts about one OS process, when available. */
export interface ProcInfo {
  readonly pid: number;
  readonly ppid: number | null;
  /** Resident set size in bytes (null when the OS did not report it). */
  readonly rssBytes: number | null;
}

/** Kind of process the sampler tracks, so ends can be told apart. */
export type ProcKind = 'client' | 'mcp' | 'service';

/**
 * Read PID/PPID/RSS for one process. Returns null when the process is gone or
 * the OS did not report it. Only numeric fields are read (never argv/env).
 */
export function readProcInfo(pid: number): ProcInfo | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  let out: string;
  try {
    out = execFileSync('ps', ['-o', 'pid=', '-o', 'ppid=', '-o', 'rss=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  const line = out.trim();
  if (line === '') {
    return null;
  }
  const parts = line.split(/\s+/);
  const readPid = Number(parts[0]);
  const readPpid = Number(parts[1]);
  const rssKb = Number(parts[2]);
  if (!Number.isInteger(readPid) || readPid !== pid) {
    return null;
  }
  return {
    pid: readPid,
    ppid: Number.isInteger(readPpid) ? readPpid : null,
    // `ps` reports RSS in 1024-byte blocks on macOS and Linux.
    rssBytes: Number.isFinite(rssKb) ? rssKb * 1024 : null,
  };
}

/** A sanitized lifecycle record for one process (no argv, no env). */
export interface ProcessLifecycle {
  readonly label: string;
  readonly kind: ProcKind;
  readonly pid: number | null;
  readonly ppid: number | null;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly lifetime_ms: number | null;
  readonly rss_min_bytes: number | null;
  readonly rss_max_bytes: number | null;
  readonly rss_last_bytes: number | null;
  readonly samples: number;
  readonly exit_code: number | null;
  readonly signal: string | null;
}

export interface ProcessSamplerOptions {
  readonly label: string;
  readonly kind: ProcKind;
  readonly pid: number;
  readonly ppid?: number | null;
  readonly now?: () => Date;
  /** Sampling period in ms; <= 0 disables periodic sampling. */
  readonly intervalMs?: number;
  /** Injectable reader (tests); defaults to `readProcInfo`. */
  readonly sample?: (pid: number) => ProcInfo | null;
}

/**
 * Track one process from spawn to exit. A first sample is taken immediately
 * (capturing the PPID), optional periodic samples update RSS min/max, and
 * `finish` records the exit code, signal and lifetime.
 */
export class ProcessSampler {
  private readonly label: string;
  private readonly kind: ProcKind;
  private readonly pid: number;
  private readonly now: () => Date;
  private readonly sample: (pid: number) => ProcInfo | null;
  /** Monotonic start (ms) — measurements never depend on the wall clock. */
  private readonly startedMono: number;
  private readonly startedAt: string;
  private ppid: number | null;
  private rssMin: number | null = null;
  private rssMax: number | null = null;
  private rssLast: number | null = null;
  private samples = 0;
  private timer: NodeJS.Timeout | null = null;
  private endedAt: string | null = null;
  private endedMono: number | null = null;
  private exitCode: number | null = null;
  private signal: string | null = null;

  constructor(opts: ProcessSamplerOptions) {
    this.label = opts.label;
    this.kind = opts.kind;
    this.pid = opts.pid;
    this.now = opts.now ?? ((): Date => new Date());
    this.sample = opts.sample ?? readProcInfo;
    this.startedMono = performance.now();
    this.startedAt = this.now().toISOString();
    const first = this.sample(this.pid);
    this.ppid = opts.ppid ?? first?.ppid ?? null;
    this.record(first);
    const interval = opts.intervalMs ?? 0;
    if (interval > 0) {
      this.timer = setInterval(() => this.record(this.sample(this.pid)), interval);
      this.timer.unref?.();
    }
  }

  private record(info: ProcInfo | null): void {
    this.samples += 1;
    if (info === null || info.rssBytes === null) {
      return;
    }
    const rss = info.rssBytes;
    this.rssLast = rss;
    this.rssMin = this.rssMin === null ? rss : Math.min(this.rssMin, rss);
    this.rssMax = this.rssMax === null ? rss : Math.max(this.rssMax, rss);
    if (this.ppid === null && info.ppid !== null) {
      this.ppid = info.ppid;
    }
  }

  /** A snapshot of the lifecycle so far (ended fields are null while running). */
  snapshot(): ProcessLifecycle {
    return {
      label: this.label,
      kind: this.kind,
      pid: this.pid,
      ppid: this.ppid,
      started_at: this.startedAt,
      ended_at: this.endedAt,
      lifetime_ms: this.endedMono === null ? null : Math.round(this.endedMono - this.startedMono),
      rss_min_bytes: this.rssMin,
      rss_max_bytes: this.rssMax,
      rss_last_bytes: this.rssLast,
      samples: this.samples,
      exit_code: this.exitCode,
      signal: this.signal,
    };
  }

  /** Stop sampling and record the end of the process. */
  finish(exitCode: number | null, signal: NodeJS.Signals | null): ProcessLifecycle {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.record(this.sample(this.pid));
    this.endedMono = performance.now();
    this.endedAt = this.now().toISOString();
    this.exitCode = exitCode;
    this.signal = signal;
    return this.snapshot();
  }
}

/** A lifecycle record for a process that was never observed (honest UNKNOWN). */
export function unknownLifecycle(
  label: string,
  kind: ProcKind,
  startedAt: string,
  reason: string,
): ProcessLifecycle {
  return {
    label: `${label} (${reason})`,
    kind,
    pid: null,
    ppid: null,
    started_at: startedAt,
    ended_at: null,
    lifetime_ms: null,
    rss_min_bytes: null,
    rss_max_bytes: null,
    rss_last_bytes: null,
    samples: 0,
    exit_code: null,
    signal: null,
  };
}
