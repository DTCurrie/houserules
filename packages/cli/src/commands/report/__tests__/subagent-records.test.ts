import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { computeSubagentRecords } from '../subagent-records.js';
import { readCorpus } from '../transcript-events.js';

function turn(id: string, model: string, cacheRead: number): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-1',
    timestamp: '2026-10-01T10:00:00Z',
    message: {
      id,
      role: 'assistant',
      model,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: cacheRead,
      },
    },
    requestId: `req-${id}`,
  });
}

function nestedLoad(path: string): string {
  return JSON.stringify({
    type: 'attachment',
    sessionId: 'sess-1',
    timestamp: '2026-10-01T10:00:00Z',
    attachment: { type: 'nested_memory', path, content: { content: 'abc' } },
  });
}

function sessionDirs(): { base: string; subDir: string } {
  const base = mkdtempSync(join(tmpdir(), 'subagent-records-'));
  const subDir = join(base, 'slug', 'sess-1', 'subagents');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(
    join(base, 'slug', 'sess-1.jsonl'),
    turn('m0', 'main-model', 5),
  );
  return { base, subDir };
}

describe('computeSubagentRecords', () => {
  it('yields one record per subagent transcript with meta, models and nested load turns', () => {
    const { base, subDir } = sessionDirs();
    writeFileSync(
      join(subDir, 'agent-aaa.jsonl'),
      [
        turn('a1', 'model-a', 100),
        nestedLoad('/secret/path/CLAUDE.md'),
        turn('a2', 'model-a', 300),
        turn('a3', 'model-a', 500),
        nestedLoad('/secret/other/CLAUDE.md'),
      ].join('\n'),
    );
    writeFileSync(
      join(subDir, 'agent-aaa.meta.json'),
      JSON.stringify({
        agentType: 'plan-reviewer',
        description: 'private free text',
        model: 'meta-model',
      }),
    );
    writeFileSync(
      join(subDir, 'agent-bbb.jsonl'),
      [nestedLoad('/x/CLAUDE.md'), turn('b1', 'model-b', 7)].join('\n'),
    );

    const records = computeSubagentRecords(readCorpus(base, ['slug']));

    expect(records).toEqual([
      {
        session: 'sess-1',
        agentId: 'aaa',
        agentType: 'plan-reviewer',
        model: 'model-a',
        turns: 3,
        firstCacheRead: 100,
        lastCacheRead: 500,
        nestedMemoryLoads: [{ turn: 1 }, { turn: 3 }],
      },
      {
        session: 'sess-1',
        agentId: 'bbb',
        model: 'model-b',
        turns: 1,
        firstCacheRead: 7,
        lastCacheRead: 7,
        nestedMemoryLoads: [{ turn: 0 }],
      },
    ]);
    const text = JSON.stringify(records);
    expect(text).not.toContain('private free text');
    expect(text).not.toContain('/secret');
  });

  it('falls back to the meta model when no turn counted', () => {
    const { base, subDir } = sessionDirs();
    writeFileSync(join(subDir, 'agent-ccc.jsonl'), nestedLoad('/x/CLAUDE.md'));
    writeFileSync(
      join(subDir, 'agent-ccc.meta.json'),
      JSON.stringify({ model: 'meta-model' }),
    );

    const records = computeSubagentRecords(readCorpus(base, ['slug']));

    expect(records).toEqual([
      {
        session: 'sess-1',
        agentId: 'ccc',
        model: 'meta-model',
        turns: 0,
        nestedMemoryLoads: [{ turn: 0 }],
      },
    ]);
  });

  it('reads a transcript of 250,000 turns and nested loads without a spread overflow', () => {
    const { base, subDir } = sessionDirs();
    const lines: string[] = [];
    for (let index = 0; index < 250_000; index += 1) {
      lines.push(nestedLoad('/x/CLAUDE.md'));
      lines.push(turn(`big-${index}`, 'model-a', index + 1));
    }
    writeFileSync(join(subDir, 'agent-big.jsonl'), lines.join('\n'));

    const [record] = computeSubagentRecords(readCorpus(base, ['slug']));

    expect(record?.turns).toBe(250_000);
    expect(record?.firstCacheRead).toBe(1);
    expect(record?.lastCacheRead).toBe(250_000);
    expect(record?.nestedMemoryLoads).toHaveLength(250_000);
    expect(record?.nestedMemoryLoads[249_999]).toEqual({ turn: 249_999 });
  });
});
