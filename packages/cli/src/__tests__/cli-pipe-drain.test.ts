import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCli } from '#test/run';

import { finish } from '../exit-drain.js';

const PIPE_BUFFER = 65_536;
const SKILL_COUNT = 3000;
const MAX_OUTPUT_BUFFER_BYTES = 64 * 1024 * 1024;
const EXIT_WAIT_LIMIT_MS = 2000;

interface BackpressureStream {
  write: (chunk: string, callback: () => void) => boolean;
  delivered: () => number;
}

function buildBackpressureStream(chunkBytes: number): BackpressureStream {
  const queue: { remaining: number; callback?: () => void }[] = [];
  let deliveredBytes = 0;
  let isPumping = false;

  function pump(): void {
    if (isPumping) return;
    isPumping = true;
    setTimeout(() => {
      isPumping = false;
      const head = queue[0];
      if (head === undefined) return;
      const step = Math.min(head.remaining, chunkBytes);
      head.remaining -= step;
      deliveredBytes += step;
      if (head.remaining === 0) {
        queue.shift();
        head.callback?.();
      }
      if (queue.length > 0) pump();
    }, 0);
  }

  return {
    write: (chunk, callback) => {
      queue.push({ remaining: Buffer.byteLength(chunk), callback });
      pump();
      return false;
    },
    delivered: () => deliveredBytes,
  };
}

describe('finish', () => {
  const CHUNK_BYTES = 1024;
  const cases = [
    { name: 'output under one chunk', stdoutBytes: 100, stderrBytes: 40 },
    {
      name: 'output over several chunks',
      stdoutBytes: CHUNK_BYTES * 5 + 7,
      stderrBytes: CHUNK_BYTES * 3 + 11,
    },
  ];

  it.each(cases)(
    'exits only after every byte of $name is delivered',
    async ({ stdoutBytes, stderrBytes }) => {
      const stdout = buildBackpressureStream(CHUNK_BYTES);
      const stderr = buildBackpressureStream(CHUNK_BYTES);
      stdout.write('o'.repeat(stdoutBytes), () => {});
      stderr.write('e'.repeat(stderrBytes), () => {});
      const exitCodes: number[] = [];
      const exitCodeSets: number[] = [];
      const delivered: { stdout: number; stderr: number }[] = [];

      await new Promise<void>((resolve) => {
        finish(3, {
          stdout,
          stderr,
          setExitCode: (code) => exitCodeSets.push(code),
          exit: (code) => {
            exitCodes.push(code);
            delivered.push({
              stdout: stdout.delivered(),
              stderr: stderr.delivered(),
            });
            resolve();
          },
        });
        setTimeout(resolve, EXIT_WAIT_LIMIT_MS);
      });

      expect(exitCodeSets).toEqual([3]);
      expect(exitCodes).toEqual([3]);
      expect(delivered).toEqual([{ stdout: stdoutBytes, stderr: stderrBytes }]);
    },
  );
});

describe('houserules report through a pipe', () => {
  let base: string;
  let repo: string;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), 'hr-pipe-'));
    repo = join(base, 'repo');
    mkdirSync(repo);
    const projects = join(base, 'config', 'projects', 'bulk');
    mkdirSync(projects, { recursive: true });
    const records = Array.from({ length: SKILL_COUNT }, (_, i) =>
      JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: `tu${i}`,
              name: 'Skill',
              input: { skill: `skill-number-${String(i).padStart(5, '0')}` },
            },
          ],
        },
      }),
    );
    writeFileSync(join(projects, 's1.jsonl'), records.join('\n'));
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it('delivers all of an output larger than the pipe buffer', () => {
    const result = runCli(['report', repo, '--slug', 'bulk'], {
      maxBuffer: MAX_OUTPUT_BUFFER_BYTES,
      env: { CLAUDE_CONFIG_DIR: join(base, 'config') },
    });
    expect(result.status).toBe(0);
    const bytes = Buffer.byteLength(result.stdout);
    expect(bytes).toBeGreaterThan(PIPE_BUFFER);
    const rows =
      result.stdout.match(/skill-number-\d{5}\s+1\s+0\s+1\s*$/gm) ?? [];
    expect(
      rows,
      'a cut output drops the rows past the pipe buffer',
    ).toHaveLength(SKILL_COUNT);
    expect(
      result.stdout.endsWith('\n'),
      'output ends mid-line when the pipe was cut',
    ).toBe(true);
  });
});
