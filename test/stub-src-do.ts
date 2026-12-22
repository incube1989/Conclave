/**
 * ARCH-003.2 · scripted stand-in for `src do` (NO LLM, test fixture only).
 *
 * The D6 lifecycle test injects this as the `src` binary so the stand can be
 * exercised end to end without any provider. It is a deterministic client of
 * the dialogue MCP server: it reads the project-local `opencode.json` from its
 * cwd, spawns the configured server and performs the exchange described in the
 * task it is given on argv.
 *
 * It is NOT a model and NOT part of the product; it never counts as D6.
 */
import { appendFileSync, readFileSync } from 'node:fs';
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

function structured(message: RpcMessage): Record<string, unknown> {
  const result = message.result as { structuredContent?: Record<string, unknown> } | undefined;
  return result?.structuredContent ?? {};
}

function call(client: StdioClient, name: string, args: unknown): Promise<RpcMessage> {
  return client.call('tools/call', { name, arguments: args });
}

function hexLabels(text: string): string[] {
  return text.match(/[0-9a-f]{32}/g) ?? [];
}

async function main(): Promise<void> {
  // Test hook: record each invocation so the R2.1 concurrency test can count
  // exactly how many provider-equivalent processes were spawned.
  const counter = process.env['CONCLAVE_STUB_COUNTER'];
  if (counter !== undefined && counter !== '') {
    appendFileSync(counter, `${process.env['CONCLAVE_PROFILE'] ?? '?'}\n`, 'utf8');
  }

  const task = process.argv[process.argv.length - 1] ?? '';
  const cwd = process.cwd();
  const config = JSON.parse(readFileSync(path.join(cwd, 'opencode.json'), 'utf8')) as OpenCodeConfig;
  const server = config.mcp?.conclave;
  const command = server?.command;
  const environment = server?.environment;
  if (command === undefined || command.length === 0 || environment === undefined) {
    throw new Error('stub: missing conclave MCP config in opencode.json');
  }
  const profile = environment['CONCLAVE_PROFILE'];
  const ownLabel = hexLabels(task)[0];
  if (ownLabel === undefined) {
    throw new Error('stub: task label missing');
  }

  const client = new StdioClient({
    command: command[0] as string,
    args: command.slice(1),
    env: { ...process.env, ...environment },
    cwd,
  });
  try {
    await initializeClient(client, `stub-${profile ?? '?'}`);
    await call(client, 'brief', {});

    if (profile === 'A') {
      const qText = `Repeat-safety question from A (label ${ownLabel}). How to resend safely after a lost ack?`;
      const q = structured(
        await call(client, 'send', {
          to: 'B',
          text: qText,
          expects_reply: true,
          client_msg_id: 'a-q1',
        }),
      );
      const qMid = String(q.mid ?? '');
      const inbox = structured(await call(client, 'inbox', { reply_to: qMid, wait_ms: 45_000 }));
      if (inbox.status !== 'delivered') {
        process.stdout.write('TIMEOUT\n');
        return;
      }
      const answerText = String(inbox.text ?? '');
      const answerMid = String(inbox.mid ?? '');
      const other = hexLabels(answerText).find((label) => label !== ownLabel) ?? ownLabel;
      process.stdout.write(
        JSON.stringify({
          question_mid: qMid,
          answer_mid: answerMid,
          label_a: ownLabel,
          label_b: other,
        }) + '\n',
      );
    } else {
      const inbox = structured(await call(client, 'inbox', { wait_ms: 45_000 }));
      if (inbox.status !== 'delivered') {
        process.stdout.write('TIMEOUT\n');
        return;
      }
      const questionText = String(inbox.text ?? '');
      const qMid = String(inbox.mid ?? '');
      const aLabel = hexLabels(questionText)[0] ?? '';
      const rText = `Answer from B: resend is safe. Repeating ${aLabel} and adding ${ownLabel}.`;
      await call(client, 'send', {
        to: 'A',
        text: rText,
        expects_reply: false,
        client_msg_id: 'b-r1',
        reply_to: qMid,
      });
      process.stdout.write('B_DONE\n');
    }
  } finally {
    client.end();
    await client.waitExit();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`stub: ${(error as Error).message}\n`);
  process.exit(1);
});
