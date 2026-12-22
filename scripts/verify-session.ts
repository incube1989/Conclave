/**
 * ARCH-003.3 · local session-resume verification helper.
 *
 * Verify ONE resume run from independent evidence: the shared room, the two
 * process journals, the external stream identity, A2's final structured result
 * (as hashes), the single activation and the exit codes.
 *
 * Usage:
 *   node dist/scripts/verify-session.js \
 *     --room <roomDir> --journal-a <dir> --journal-b <dir> \
 *     --activations <dir> --report <evidence.json>
 *
 * Exit codes: 0 PASS, 1 FAIL, 3 INCONCLUSIVE, 2 usage error.
 * Prints only obfuscated fields (no raw text, no labels, no secrets).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { projectRoot } from '../src/probe.js';
import {
  parseResumeExpectations,
  verifySessionResume,
  type ResumeEvidence,
} from '../src/session-verify.js';

interface ParsedArgs {
  room?: string;
  journalA?: string;
  journalB?: string;
  activations?: string;
  report?: string;
}

const VALUE_FLAGS = ['--room', '--journal-a', '--journal-b', '--activations', '--report'] as const;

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
      else if (flag === '--journal-a') args.journalA = value;
      else if (flag === '--journal-b') args.journalB = value;
      else if (flag === '--activations') args.activations = value;
      else args.report = value;
    }
  }
  return args;
}

function resolve(root: string, value: string): string {
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

function main(): void {
  let args: ParsedArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`verify-session: ${(error as Error).message}\n`);
    process.exit(2);
    return;
  }

  if (
    args.room === undefined ||
    args.journalA === undefined ||
    args.journalB === undefined ||
    args.activations === undefined ||
    args.report === undefined
  ) {
    process.stderr.write(
      'usage: verify-session --room <dir> --journal-a <dir> --journal-b <dir> --activations <dir> --report <evidence.json>\n',
    );
    process.exit(2);
    return;
  }

  const root = projectRoot();
  const expectations = ((): ReturnType<typeof parseResumeExpectations> => {
    try {
      return parseResumeExpectations(JSON.parse(readFileSync(resolve(root, args.report as string), 'utf8')));
    } catch (error) {
      process.stderr.write(`verify-session: cannot read evidence: ${(error as Error).message}\n`);
      process.exit(2);
      return null;
    }
  })();
  if (expectations === null) {
    process.stderr.write('verify-session: evidence file is missing required fields\n');
    process.exit(2);
    return;
  }

  const evidence: ResumeEvidence = {
    roomDir: resolve(root, args.room),
    journalA: resolve(root, args.journalA),
    journalB: resolve(root, args.journalB),
    activationDir: resolve(root, args.activations),
    expectations,
  };
  const result = verifySessionResume(evidence);
  process.stdout.write(
    JSON.stringify({
      status: result.status,
      ok: result.ok,
      reasons: result.reasons,
      inconclusive: result.inconclusive,
      observed: result.observed,
    }) + '\n',
  );
  process.exit(result.status === 'PASS' ? 0 : result.status === 'FAIL' ? 1 : 3);
}

main();
