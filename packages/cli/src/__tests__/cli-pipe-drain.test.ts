import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCli } from '#test/run';

const PIPE_BUFFER = 65_536;
const SKILL_COUNT = 3000;
const MAX_OUTPUT_BUFFER_BYTES = 64 * 1024 * 1024;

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
