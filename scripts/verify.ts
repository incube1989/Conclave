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
 * Exit code 0 on match, 1 on mismatch, 2 on bad usage.
 * Prints only obfuscated fields (no nonce, no secrets).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { verifyCall } from '../src/journal.js';
import { projectRoot, resolveJournalDir } from '../src/probe.js';

interface ParsedArgs {
  session?: string;
  nonce?: string;
  dir?: string;
  json?: string;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const args: ParsedArgs = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--session' || flag === '--nonce' || flag === '--dir') {
      const value = argv[i + 1];
      if (value === undefined) {
        throw new Error(`missing value for ${flag}`);
      }
      i += 1;
      if (flag === '--session') args.session = value;
      else if (flag === '--nonce') args.nonce = value;
      else args.dir = value;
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

function main(): void {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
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
      'usage: verify --session <id> --nonce <hex> [--dir <journalDir>]\n' +
        '       verify --json-file <path-to-client-json>\n',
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

  const result = verifyCall(dir, session, nonce);
  process.stdout.write(
    JSON.stringify({ dir, session_id: session, ok: result.ok, reason: result.reason }) + '\n',
  );
  process.exit(result.ok ? 0 : 1);
}

main();
