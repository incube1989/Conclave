/**
 * ARCH-003.1 · local correlation helper.
 *
 * Compare a (session_id, nonce) pair reported by a live MCP client with the
 * successful `tools/call brief` record in the probe journal.
 *
 * Usage:
 *   node dist/scripts/verify.js --session <id> --nonce <hex> [--dir <journalDir>]
 *   node dist/scripts/verify.js --json-file <path-to-client-json>
 *
 * S6 options (profile conformance + freshness):
 *   --profile B                 require the matched record to be profile B
 *   --since <ISO-8601 UTC>      require the record ts >= since
 *   --since-file <path>         read the since timestamp from a file (trimmed)
 *
 * Exit code 0 on match, 1 on mismatch, 2 on bad usage.
 * Prints only obfuscated fields (no nonce, no secrets).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { verifyCall, type VerifyOptions } from '../src/journal.js';
import { projectRoot, resolveJournalDir } from '../src/probe.js';

interface ParsedArgs {
  session?: string;
  nonce?: string;
  dir?: string;
  profile?: string;
  since?: string;
  sinceFile?: string;
  json?: string;
}

const VALUE_FLAGS = ['--session', '--nonce', '--dir', '--profile', '--since', '--since-file'] as const;

function parseArgs(argv: readonly string[]): ParsedArgs {
  const args: ParsedArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag !== undefined && (VALUE_FLAGS as readonly string[]).includes(flag)) {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`missing value for ${flag}`);
      }
      i += 1;
      if (flag === '--session') args.session = value;
      else if (flag === '--nonce') args.nonce = value;
      else if (flag === '--dir') args.dir = value;
      else if (flag === '--profile') args.profile = value;
      else if (flag === '--since') args.since = value;
      else args.sinceFile = value;
    } else if (flag === '--json') {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error('missing value for --json');
      }
      i += 1;
      args.json = value;
    } else if (flag === '--json-file') {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error('missing value for --json-file');
      }
      i += 1;
      args.json = readFileSync(value, 'utf8');
    }
  }
  return args;
}

function resolveSince(args: ParsedArgs): string | undefined {
  if (args.since !== undefined) {
    return args.since;
  }
  if (args.sinceFile !== undefined) {
    const raw = readFileSync(args.sinceFile, 'utf8').trim();
    if (raw === '') {
      throw new Error(`--since-file ${args.sinceFile} is empty`);
    }
    return raw;
  }
  return undefined;
}

function main(): void {
  let args: ParsedArgs;
  let since: string | undefined;
  try {
    args = parseArgs(process.argv.slice(2));
    since = resolveSince(args);
  } catch (error) {
    process.stderr.write(`verify: ${(error as Error).message}\n`);
    process.exit(2);
    return;
  }

  let session = args.session;
  let nonce = args.nonce;
  if (args.json !== undefined) {
    try {
      const parsed = JSON.parse(args.json) as { session_id?: unknown; nonce?: unknown };
      if (typeof parsed.session_id === 'string') session = parsed.session_id;
      if (typeof parsed.nonce === 'string') nonce = parsed.nonce;
    } catch {
      process.stderr.write('verify: --json/--json-file is not valid JSON\n');
      process.exit(2);
      return;
    }
  }

  if (session === undefined || nonce === undefined) {
    process.stderr.write(
      'usage: verify --session <id> --nonce <hex> [--dir <journalDir>] [--profile B] [--since <iso> | --since-file <path>]\n' +
        '       verify --json-file <path-to-client-json> [--dir <journalDir>] [--profile B]\n',
    );
    process.exit(2);
    return;
  }

  const root = projectRoot();
  const dir =
    args.dir !== undefined
      ? path.isAbsolute(args.dir)
        ? args.dir
        : path.resolve(root, args.dir)
      : resolveJournalDir(process.env, root);

  const options: VerifyOptions = {
    ...(args.profile !== undefined ? { profile: args.profile } : {}),
    ...(since !== undefined ? { since } : {}),
  };

  const result = verifyCall(dir, session, nonce, options);
  process.stdout.write(
    JSON.stringify({
      dir,
      session_id: session,
      profile: args.profile ?? null,
      since: since ?? null,
      ok: result.ok,
      reason: result.reason,
    }) + '\n',
  );
  process.exit(result.ok ? 0 : 1);
}

main();
