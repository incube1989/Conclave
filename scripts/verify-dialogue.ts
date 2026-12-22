/**
 * ARCH-003.2 · local dialogue verification helper.
 *
 * Compare one run's shared room with a local expectations file and report
 * whether the exchange is a single question + linked answer with independent
 * sessions and the expected labels.
 *
 * Usage:
 *   node dist/scripts/verify-dialogue.js --room <dir> --report <expectations.json>
 *
 * Exit code 0 on match, 1 on mismatch, 2 on bad usage.
 * Prints only obfuscated fields (no raw text, no secrets).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseExpectations, verifyDialogue } from '../src/dialogue-verify.js';
import { projectRoot } from '../src/probe.js';

interface ParsedArgs {
  room?: string;
  report?: string;
}

const VALUE_FLAGS = ['--room', '--report'] as const;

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
      if (flag === '--room') args.room = value;
      else args.report = value;
    }
  }
  return args;
}

function main(): void {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`verify-dialogue: ${(error as Error).message}\n`);
    process.exit(2);
    return;
  }

  if (args.room === undefined || args.report === undefined) {
    process.stderr.write(
      'usage: verify-dialogue --room <dir> --report <expectations.json>\n',
    );
    process.exit(2);
    return;
  }

  const root = projectRoot();
  const roomDir = path.isAbsolute(args.room) ? args.room : path.resolve(root, args.room);
  const reportPath = path.isAbsolute(args.report) ? args.report : path.resolve(root, args.report);

  let expectations;
  try {
    const raw = readFileSync(reportPath, 'utf8');
    expectations = parseExpectations(JSON.parse(raw));
  } catch (error) {
    process.stderr.write(`verify-dialogue: cannot read expectations: ${(error as Error).message}\n`);
    process.exit(2);
    return;
  }
  if (expectations === null) {
    process.stderr.write('verify-dialogue: expectations file is missing required fields\n');
    process.exit(2);
    return;
  }

  const result = verifyDialogue(roomDir, expectations);
  process.stdout.write(
    JSON.stringify({
      dir: roomDir,
      run_id: expectations.runId,
      ok: result.ok,
      reasons: result.reasons,
      observed: result.observed,
    }) + '\n',
  );
  process.exit(result.ok ? 0 : 1);
}

main();
