import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildReportDocument } from '../report-document.js';
import { emptyCorpus, ingestTranscript } from '../transcript-events.js';

describe('buildReportDocument bashWall', () => {
  it('carries the family table over the corpus Bash calls', () => {
    const corpus = emptyCorpus(['slug']);
    const records = [
      {
        type: 'assistant',
        timestamp: '2026-10-01T10:00:00.000Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'b1',
              name: 'Bash',
              input: { command: 'pnpm --filter @x/y run test' },
            },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-10-01T10:00:07.500Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'b1', content: '' }],
        },
      },
    ];
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      records.map((record) => JSON.stringify(record)).join('\n'),
    );

    const document = buildReportDocument(
      corpus,
      mkdtempSync(join(tmpdir(), 'report-document-')),
      { label: 'work', cliVersion: '0.7.0' },
    );

    expect(document.bashWall?.families[0]).toEqual({
      family: 'pnpm test',
      calls: 1,
      subagentCalls: 0,
      unscopedCalls: 0,
      seconds: 7.5,
      medianSeconds: 7.5,
      p90Seconds: 7.5,
    });
  });
});

describe('buildReportDocument subagents', () => {
  const options = { label: 'work', cliVersion: '0.7.0' };

  it('omits the field when the corpus holds no subagent transcript', () => {
    const root = mkdtempSync(join(tmpdir(), 'report-doc-nosub-'));

    const document = buildReportDocument(emptyCorpus(['slug']), root, options);

    expect('subagents' in document).toBe(false);
  });

  it('carries the corpus subagent records', () => {
    const root = mkdtempSync(join(tmpdir(), 'report-doc-sub-'));
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'agent-zzz.jsonl',
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          model: 'model-a',
          usage: { input_tokens: 1, cache_read_input_tokens: 9 },
        },
      }),
      {
        file: 'sess-1.jsonl',
        turns: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        toolResults: 0,
        models: new Set(),
        sidechainTurns: 0,
        skippedLines: 0,
        excludedPlaceholderRecords: 0,
        byOrigin: {
          main: { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          subagent: {
            turns: 0,
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
        byModel: new Map(),
      },
    );

    const document = buildReportDocument(corpus, root, options);

    expect(document.subagents).toEqual([
      {
        session: 'sess-1',
        agentId: 'zzz',
        model: 'model-a',
        turns: 1,
        firstCacheRead: 9,
        lastCacheRead: 9,
        nestedMemoryLoads: [],
      },
    ]);
  });
});

describe('buildReportDocument hook run log', () => {
  it('reads the log under the repo root it is given', () => {
    const root = mkdtempSync(join(tmpdir(), 'report-document-log-'));
    mkdirSync(join(root, '.claude/state'), { recursive: true });
    writeFileSync(
      join(root, '.claude/state/hook-runs.jsonl'),
      `${JSON.stringify({
        at: '2026-11-02T10:00:00.000Z',
        event: 'PreToolUse',
        script: 'guard-bash.mjs',
        exitCode: 0,
        hasOutput: false,
        durationMilliseconds: 40,
      })}\n`,
    );

    const document = buildReportDocument(emptyCorpus(['slug']), root, {
      label: 'work',
      cliVersion: '0.7.0',
    });

    expect(document.hooks.runLog).toEqual({
      stopScripts: [],
      stopPaths: [],
      guard: { runs: 1, medianMilliseconds: 40, totalSeconds: 0 },
    });
  });
});

describe('buildReportDocument kit versions', () => {
  it('marks a session with no banner unknown, not the export-time CLI version', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      JSON.stringify({ type: 'user', sessionId: 'sess-1' }),
    );

    const document = buildReportDocument(
      corpus,
      mkdtempSync(join(tmpdir(), 'report-document-kit-')),
      { label: 'work', cliVersion: '0.7.0' },
    );

    expect(document.kitVersions?.rows).toEqual([
      { sessionId: 'sess-1', source: 'unknown' },
    ]);
  });
});
