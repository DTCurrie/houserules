import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  emptyCorpus,
  ingestTranscript,
  readCorpus,
} from '../transcript-events.js';
import { computeTokenUsage, renderTokenUsage } from '../token-usage.js';

function line(record: unknown): string {
  return JSON.stringify(record);
}

function stamped(timestamp: string, sessionId = 'sess-1'): string {
  return line({
    type: 'user',
    sessionId,
    timestamp,
    message: { role: 'user', content: 'hi' },
  });
}

function attachment(
  type: string,
  fields: Record<string, unknown>,
  sessionId = 'sess-1',
): string {
  return line({
    type: 'user',
    sessionId,
    timestamp: '2026-10-01T10:00:00.000Z',
    attachment: { type, ...fields },
  });
}

describe('readCorpus since filter', () => {
  let base: string;
  const since = Date.parse('2026-08-23');

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'corpus-'));
    mkdirSync(join(base, 'slug'));
  });

  function write(name: string, content: string): string {
    const path = join(base, 'slug', name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content);
    return path;
  }

  it('skips a file that starts before since, with its subagent transcripts', () => {
    write('old.jsonl', stamped('2026-08-01T00:00:00.000Z', 'old'));
    write(
      'old/subagents/agent-1.jsonl',
      stamped('2026-09-01T00:00:00.000Z', 'old'),
    );

    const corpus = readCorpus(base, ['slug'], { since });

    expect(corpus.files).toEqual([]);
    expect(corpus.sessions.size).toBe(0);
    expect(corpus.lines).toBe(0);
    expect(corpus.lastTs).toBeUndefined();
    expect(corpus.skippedBySince).toBe(1);
  });

  it('keeps a file that starts after since', () => {
    write('new.jsonl', stamped('2026-09-01T00:00:00.000Z', 'new'));

    const corpus = readCorpus(base, ['slug'], { since });

    expect(corpus.files.map((f) => f.file)).toEqual(['new.jsonl']);
    expect(corpus.lines).toBe(1);
    expect(corpus.skippedBySince).toBe(0);
  });

  it('judges a file by its first timestamped record, skipping unparseable and untimed lines', () => {
    write(
      'mixed.jsonl',
      `not json\n${line({ type: 'summary' })}\n${stamped('2026-08-01T00:00:00.000Z')}\n${stamped('2026-09-01T00:00:00.000Z')}\n`,
    );

    const corpus = readCorpus(base, ['slug'], { since });

    expect(corpus.files).toEqual([]);
  });

  it('skips a file with no timestamps when its mtime predates since', () => {
    const path = write('untimed.jsonl', line({ type: 'summary' }));
    const old = new Date('2026-08-01T00:00:00.000Z');
    utimesSync(path, old, old);

    const corpus = readCorpus(base, ['slug'], { since });

    expect(corpus.files).toEqual([]);
    expect(corpus.skippedBySince).toBe(1);
  });

  it('keeps a file with no timestamps when its mtime is recent', () => {
    write('untimed.jsonl', line({ type: 'summary' }));

    const corpus = readCorpus(base, ['slug'], { since });

    expect(corpus.files.map((f) => f.file)).toEqual(['untimed.jsonl']);
  });

  it('keeps every file when no since is given', () => {
    write('old.jsonl', stamped('2026-08-01T00:00:00.000Z', 'old'));
    write('new.jsonl', stamped('2026-09-01T00:00:00.000Z', 'new'));

    const corpus = readCorpus(base, ['slug']);

    expect(corpus.files.map((f) => f.file)).toEqual(['new.jsonl', 'old.jsonl']);
    expect(corpus.skippedBySince).toBe(0);
  });
});

describe('ingestTranscript resident captures', () => {
  it('sizes every session-start attachment once, keeping the first value seen', () => {
    const corpus = emptyCorpus(['slug']);

    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        attachment('prompt_snapshot', {
          systemPrompt: ['part one', 'pärt two'],
        }),
        attachment('prompt_snapshot', { systemPrompt: ['replayed'] }),
        attachment('instructions', {
          files: [
            { path: '/Users/x/CLAUDE.md', type: 'Project', content: 'abcd' },
            { path: '/Users/x/MEMORY.md', type: 'AutoMem', content: 'éé' },
          ],
        }),
        attachment('skill_listing', { content: 'twelve chars', skillCount: 3 }),
        attachment('agent_listing_delta', {
          isInitial: false,
          addedLines: ['late addition'],
          addedTypes: ['later'],
        }),
        attachment('agent_listing_delta', {
          isInitial: true,
          addedLines: ['one', 'two'],
          addedTypes: ['a', 'b'],
        }),
        attachment('output_style_instructions', {
          style: { name: 'Prose', prompt: 'be terse' },
        }),
      ].join('\n'),
    );

    expect(corpus.residentCaptures.get('sess-1')).toEqual({
      sessionId: 'sess-1',
      ts: Date.parse('2026-10-01T10:00:00.000Z'),
      systemPromptBytes: 17,
      instructionFiles: [
        { type: 'Project', bytes: 4 },
        { type: 'AutoMem', bytes: 4 },
      ],
      skillListingBytes: 12,
      skillCount: 3,
      agentListingBytes: 6,
      agentCount: 2,
      outputStyleBytes: 8,
      nestedMemoryLoads: 0,
      nestedMemoryBytes: 0,
      nestedMemoryByOrigin: {
        main: { loads: 0, bytes: 0 },
        subagent: { loads: 0, bytes: 0 },
      },
      nestedMemoryFiles: new Map(),
    });
  });

  it('accumulates every nested memory load', () => {
    const corpus = emptyCorpus(['slug']);

    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        attachment('nested_memory', {
          path: '/Users/x/packages/cli/CLAUDE.md',
          content: { path: '/Users/x/packages/cli/CLAUDE.md', content: 'abc' },
        }),
        attachment('nested_memory', { content: { content: 'defgh' } }),
      ].join('\n'),
    );

    const kept = corpus.residentCaptures.get('sess-1');
    expect(kept?.nestedMemoryLoads).toBe(2);
    expect(kept?.nestedMemoryBytes).toBe(8);
    expect([...(kept?.nestedMemoryFiles ?? [])]).toEqual([
      ['/Users/x/packages/cli/CLAUDE.md', { loads: 1, bytes: 3 }],
      ['(unnamed)', { loads: 1, bytes: 5 }],
    ]);
    expect(kept?.systemPromptBytes).toBeUndefined();
  });

  it('records 0 bytes when systemPrompt is not an array and no file paths anywhere', () => {
    const corpus = emptyCorpus(['slug']);

    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      attachment('prompt_snapshot', { systemPrompt: 'a plain string' }),
    );

    const kept = corpus.residentCaptures.get('sess-1');
    expect(kept?.systemPromptBytes).toBe(0);
    expect(JSON.stringify(kept)).not.toContain('/');
  });
});

describe('ingestTranscript record stamps', () => {
  it('collects every distinct version stamp', () => {
    const corpus = emptyCorpus(['slug']);

    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        line({ type: 'user', version: '2.1.300' }),
        line({ type: 'user', version: '2.1.302' }),
        line({ type: 'user', version: '2.1.302' }),
      ].join('\n'),
    );

    expect([...corpus.claudeVersions].sort()).toEqual(['2.1.300', '2.1.302']);
  });

  it('tracks the min and max timestamps regardless of record order', () => {
    const corpus = emptyCorpus(['slug']);

    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        stamped('2026-09-05T00:00:00.000Z'),
        stamped('2026-09-01T00:00:00.000Z'),
        stamped('2026-09-09T00:00:00.000Z'),
      ].join('\n'),
    );

    expect(corpus.firstTs).toBe(Date.parse('2026-09-01T00:00:00.000Z'));
    expect(corpus.lastTs).toBe(Date.parse('2026-09-09T00:00:00.000Z'));
  });
});

describe('ingestTranscript entrypoint', () => {
  it('records the entrypoint carried by the session-start records', () => {
    const corpus = emptyCorpus(['slug']);
    const line = JSON.stringify({
      type: 'user',
      sessionId: 'sess-sdk',
      timestamp: '2026-10-01T10:00:00.000Z',
      entrypoint: 'sdk-cli',
      attachment: { type: 'prompt_snapshot', systemPrompt: ['abc'] },
    });

    ingestTranscript(corpus, 'sess-sdk.jsonl', line);

    expect(corpus.residentCaptures.get('sess-sdk')?.entrypoint).toBe('sdk-cli');
  });
});

describe('ingestTranscript per-session usage', () => {
  function turn(
    timestamp: string,
    model: string | undefined,
    usage: [number, number, number, number],
  ): string {
    return line({
      type: 'assistant',
      sessionId: 'sess-1',
      timestamp,
      message: {
        role: 'assistant',
        model,
        usage: {
          input_tokens: usage[0],
          output_tokens: usage[1],
          cache_read_input_tokens: usage[2],
          cache_creation_input_tokens: usage[3],
        },
      },
    });
  }

  function ingestPair() {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        turn('2026-10-01T10:00:00Z', 'model-a', [10, 20, 100, 5]),
        turn('2026-10-01T10:01:00Z', 'model-a', [1, 2, 3, 4]),
      ].join('\n'),
    );
    const row = corpus.files[0]!;
    ingestTranscript(
      corpus,
      'agent-1.jsonl',
      [
        turn('2026-10-01T10:05:00Z', 'model-b', [7, 8, 9, 10]),
        turn('2026-10-01T10:04:00Z', undefined, [2, 3, 0, 1]),
      ].join('\n'),
      row,
    );
    return row;
  }

  it('counts one API response split over several records once', () => {
    function block(extra: Record<string, unknown>) {
      return line({
        type: 'assistant',
        sessionId: 'sess-1',
        timestamp: '2026-10-01T10:00:00Z',
        requestId: 'req-1',
        message: {
          id: 'msg-1',
          role: 'assistant',
          model: 'model-a',
          usage: {
            input_tokens: 10,
            output_tokens: 20,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 5,
          },
          ...extra,
        },
      });
    }
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        block({ content: [{ type: 'thinking' }] }),
        block({ content: [{ type: 'text', text: 'a' }] }),
        block({ content: [{ type: 'tool_use', id: 't1', name: 'Bash' }] }),
        line({
          type: 'assistant',
          sessionId: 'sess-1',
          timestamp: '2026-10-01T10:00:01Z',
          requestId: 'req-2',
          message: { id: 'msg-2', role: 'assistant', model: 'model-a' },
        }),
      ].join('\n'),
    );
    const row = corpus.files[0]!;

    expect(row.turns).toBe(1);
    expect(row.input).toBe(10);
    expect(row.output).toBe(20);
    expect(row.cacheRead).toBe(100);
    expect(row.cacheWrite).toBe(5);
    expect(row.byOrigin.main.turns).toBe(1);
    expect(row.byModel.get('model-a')?.turns).toBe(1);
    expect(row.byModel.get('model-a')?.input).toBe(10);
  });

  it('splits tokens by origin, by model, and spans the folded timestamps', () => {
    const row = ingestPair();

    expect(row.byOrigin.main).toEqual({
      turns: 2,
      input: 11,
      output: 22,
      cacheRead: 103,
      cacheWrite: 9,
      cacheWrite1h: 0,
    });
    expect(row.byOrigin.subagent).toEqual({
      turns: 2,
      input: 9,
      output: 11,
      cacheRead: 9,
      cacheWrite: 11,
      cacheWrite1h: 0,
    });
    expect(row.byModel.get('model-a')).toEqual({
      turns: 2,
      input: 11,
      output: 22,
      cacheRead: 103,
      cacheWrite: 9,
      cacheWrite1h: 0,
    });
    // The model-less subagent turn counts toward its origin but opens no model slice.
    expect(row.byModel.get('model-b')).toEqual({
      turns: 1,
      input: 7,
      output: 8,
      cacheRead: 9,
      cacheWrite: 10,
      cacheWrite1h: 0,
    });
    expect(row.byModel.size).toBe(2);
    expect(row.firstTs).toBe(Date.parse('2026-10-01T10:00:00Z'));
    expect(row.lastTs).toBe(Date.parse('2026-10-01T10:05:00Z'));
  });

  it('keeps the row totals equal to the sum of both origins', () => {
    const row = ingestPair();

    expect(row.turns).toBe(4);
    expect(row.input).toBe(20);
    expect(row.output).toBe(33);
    expect(row.cacheRead).toBe(112);
    expect(row.cacheWrite).toBe(20);
  });
});

describe('readCorpus per-session usage origin', () => {
  it('files the main transcript under main and the subagent transcript under subagent', () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-origin-'));
    mkdirSync(join(base, 'slug', 'sess-1', 'subagents'), { recursive: true });
    function turn(input: number, output: number, model: string) {
      return line({
        type: 'assistant',
        sessionId: 'sess-1',
        timestamp: '2026-10-01T10:00:00Z',
        message: {
          role: 'assistant',
          model,
          usage: {
            input_tokens: input,
            output_tokens: output,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      });
    }
    writeFileSync(join(base, 'slug', 'sess-1.jsonl'), turn(5, 6, 'model-a'));
    writeFileSync(
      join(base, 'slug', 'sess-1', 'subagents', 'agent-x.jsonl'),
      turn(30, 40, 'model-b'),
    );

    const corpus = readCorpus(base, ['slug']);
    const row = corpus.files[0]!;

    expect(row.byOrigin.main).toEqual({
      turns: 1,
      input: 5,
      output: 6,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    });
    expect(row.byOrigin.subagent).toEqual({
      turns: 1,
      input: 30,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    });
  });
});

describe('subagent placeholder usage before Claude Code 2.1.307', () => {
  // A record with no version stamp is counted: nothing proves it is a placeholder.
  it('excludes sub-2.1.307 subagent records from totals and counts them', () => {
    const base = mkdtempSync(join(tmpdir(), 'corpus-placeholder-'));
    mkdirSync(join(base, 'slug', 'sess-1', 'subagents'), { recursive: true });
    function turn(output: number, version?: string) {
      return line({
        type: 'assistant',
        sessionId: 'sess-1',
        timestamp: '2026-10-01T10:00:00Z',
        ...(version === undefined ? {} : { version }),
        message: {
          role: 'assistant',
          model: 'model-a',
          usage: { input_tokens: 1, output_tokens: output },
        },
      });
    }
    // 2.1.31 is numerically below 2.1.307 though it sorts above it as a string.
    writeFileSync(
      join(base, 'slug', 'sess-1.jsonl'),
      turn(1000, '2.1.302') + '\n',
    );
    writeFileSync(
      join(base, 'slug', 'sess-1', 'subagents', 'agent-x.jsonl'),
      [
        turn(8, '2.1.302'),
        turn(3, '2.1.306'),
        turn(16, '2.1.31'),
        turn(100, '2.1.307'),
        turn(200, '2.1.322'),
        turn(400, '2.2.0'),
        turn(50),
      ].join('\n'),
    );

    const corpus = readCorpus(base, ['slug']);
    const row = corpus.files[0]!;

    expect(row.byOrigin.main.output).toBe(1000);
    expect(row.byOrigin.main.turns).toBe(1);
    expect(row.byOrigin.subagent).toEqual({
      turns: 7,
      input: 4,
      output: 750,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
    });
    expect(row.output).toBe(1750);
    expect(row.turns).toBe(8);
    expect(row.excludedPlaceholderRecords).toBe(3);
    expect(computeTokenUsage(corpus).totals.excludedPlaceholderRecords).toBe(3);
    expect(renderTokenUsage(computeTokenUsage(corpus)).join('\n')).toContain(
      '3 subagent record(s) from Claude Code before 2.1.307 had placeholder token usage',
    );
  });
});

describe('ingestTranscript 1-hour cache writes and main requests', () => {
  function response(
    id: string,
    usage: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ): string {
    return line({
      type: 'assistant',
      sessionId: 'sess-1',
      timestamp: '2026-11-18T10:00:00.000Z',
      requestId: `req-${id}`,
      message: {
        id: `msg-${id}`,
        role: 'assistant',
        model: 'model-a',
        usage,
        content: [{ type: 'text', text: 'x' }],
      },
      ...extra,
    });
  }

  it('sums the 1-hour part of cache writes and leaves cacheWrite as the total', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      [
        response('1', {
          cache_creation_input_tokens: 30,
          cache_creation: {
            ephemeral_1h_input_tokens: 20,
            ephemeral_5m_input_tokens: 10,
          },
        }),
        response('2', { cache_creation_input_tokens: 7 }),
        response('3', {
          cache_creation_input_tokens: 4,
          cache_creation: { ephemeral_1h_input_tokens: 4 },
        }),
      ].join('\n'),
    );
    const row = corpus.files[0]!;

    expect(row.cacheWrite).toBe(41);
    expect(row.cacheWrite1h).toBe(24);
    expect(row.byOrigin.main.cacheWrite1h).toBe(24);
    expect(row.byModel.get('model-a')?.cacheWrite1h).toBe(24);
  });

  it('counts a response split over content-block records once in 1-hour writes and main requests', () => {
    const split = response('1', {
      input_tokens: 2,
      output_tokens: 9,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_1h_input_tokens: 30 },
    });
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(corpus, 'sess-1.jsonl', [split, split, split].join('\n'));

    expect(corpus.files[0]!.cacheWrite1h).toBe(30);
    expect(corpus.sessions.get('sess-1')?.mainRequests).toEqual([
      {
        ts: Date.parse('2026-11-18T10:00:00.000Z'),
        model: 'model-a',
        input: 2,
        output: 9,
        cacheRead: 50,
        cacheWrite: 30,
        cacheWrite1h: 30,
      },
    ]);
  });

  it('keys main requests by the file name when a record has no session id', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'fallback-id.jsonl',
      line({
        type: 'assistant',
        message: { role: 'assistant', usage: { output_tokens: 3 } },
      }),
    );

    expect(corpus.sessions.get('fallback-id')?.mainRequests).toEqual([
      {
        ts: undefined,
        model: undefined,
        input: 0,
        output: 3,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
      },
    ]);
  });

  it('adds no main requests from a folded subagent transcript but still counts its 1-hour writes', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      response('1', { output_tokens: 1 }),
    );
    const row = corpus.files[0]!;
    ingestTranscript(
      corpus,
      'agent-1.jsonl',
      response('2', {
        output_tokens: 5,
        cache_creation_input_tokens: 8,
        cache_creation: { ephemeral_1h_input_tokens: 8 },
      }),
      row,
    );

    expect(
      corpus.sessions.get('sess-1')?.mainRequests.map((r) => r.output),
    ).toEqual([1]);
    expect(row.byOrigin.subagent.cacheWrite1h).toBe(8);
    expect(row.byOrigin.main.cacheWrite1h).toBe(0);
  });

  it('leaves the 1-hour part out of a placeholder-usage subagent record', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      response('1', { output_tokens: 1 }),
    );
    const row = corpus.files[0]!;
    ingestTranscript(
      corpus,
      'agent-1.jsonl',
      response(
        '2',
        {
          cache_creation_input_tokens: 8,
          cache_creation: { ephemeral_1h_input_tokens: 8 },
        },
        { version: '2.1.302' },
      ),
      row,
    );

    expect(row.cacheWrite1h).toBe(0);
  });
});

describe('ingestTranscript stop hook summaries', () => {
  function summary(fields: Record<string, unknown>, sessionId = 'sess-1') {
    return line({
      type: 'system',
      subtype: 'stop_hook_summary',
      sessionId,
      timestamp: '2026-11-18T10:00:00.000Z',
      ...fields,
    });
  }

  it('reads one run per hook with the statusMessage preferred over the command, stamped 2.1.322', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      summary({
        version: '2.1.322',
        hookInfos: [
          { command: 'node check.mjs', durationMs: 84 },
          {
            command: 'node lint.mjs',
            statusMessage: 'Running lint',
            durationMs: 44,
          },
        ],
        hookErrors: ['boom'],
        preventedContinuation: true,
      }),
    );

    expect(corpus.sessions.get('sess-1')?.stopHookSummaries).toEqual([
      {
        hooks: [
          { command: 'node check.mjs', durationMs: 84 },
          { command: 'Running lint', durationMs: 44 },
        ],
        errorCount: 1,
        preventedContinuation: true,
        version: '2.1.322',
        isSubagent: false,
        ts: Date.parse('2026-11-18T10:00:00.000Z'),
        file: 'sess-1.jsonl',
      },
    ]);
  });

  it('defaults a summary stamped 2.1.327 with no hookErrors and a hook with no duration', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      summary({
        version: '2.1.327',
        hookInfos: [{ command: 'node a.mjs' }, null, {}],
      }),
    );

    expect(corpus.sessions.get('sess-1')?.stopHookSummaries).toEqual([
      {
        hooks: [{ command: 'node a.mjs', durationMs: undefined }],
        errorCount: 0,
        preventedContinuation: false,
        version: '2.1.327',
        isSubagent: false,
        ts: Date.parse('2026-11-18T10:00:00.000Z'),
        file: 'sess-1.jsonl',
      },
    ]);
  });

  it('survives a summary with no hookInfos and marks a folded subagent summary', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(corpus, 'sess-1.jsonl', stamped('2026-11-18T10:00:00Z'));
    const row = corpus.files[0]!;
    ingestTranscript(
      corpus,
      'agent-1.jsonl',
      summary({ hookInfos: 'oops' }),
      row,
    );

    expect(corpus.sessions.get('sess-1')?.stopHookSummaries).toEqual([
      {
        hooks: [],
        errorCount: 0,
        preventedContinuation: false,
        version: undefined,
        isSubagent: true,
        ts: Date.parse('2026-11-18T10:00:00.000Z'),
        file: 'sess-1.jsonl',
      },
    ]);
  });
});

describe('ingestTranscript Artifact actions', () => {
  function toolUse(name: string, input: Record<string, unknown>, id: string) {
    return {
      type: 'tool_use',
      id,
      name,
      input,
    };
  }

  it('records the action of an Artifact call and ignores a non-string action or another tool', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'sess-1.jsonl',
      line({
        type: 'assistant',
        sessionId: 'sess-1',
        message: {
          role: 'assistant',
          content: [
            toolUse('Artifact', { action: 'update' }, 'a1'),
            toolUse('Artifact', { action: 7 }, 'a2'),
            toolUse('Artifact', {}, 'a3'),
            toolUse('Bash', { action: 'update', command: 'ls' }, 'b1'),
          ],
        },
      }),
    );

    expect(
      corpus.sessions.get('sess-1')?.toolUses.map((use) => use.action),
    ).toEqual(['update', undefined, undefined, undefined]);
  });
});

describe('Bash calls across a main and a subagent transcript', () => {
  function bashPair(
    id: string,
    command: string,
    startedAt: string,
    answeredAt: string,
  ): string {
    return [
      line({
        type: 'assistant',
        timestamp: startedAt,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
        },
      }),
      line({
        type: 'user',
        timestamp: answeredAt,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
        },
      }),
    ].join('\n');
  }

  it('tags the subagent call with its parent session and keeps both', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'parent.jsonl',
      bashPair(
        'm1',
        'pnpm test',
        '2026-10-01T10:00:00.000Z',
        '2026-10-01T10:00:04.500Z',
      ),
    );
    const usage = corpus.files[0];
    ingestTranscript(
      corpus,
      'agent-1.jsonl',
      bashPair(
        's1',
        'git status',
        '2026-10-01T10:01:00.000Z',
        '2026-10-01T10:01:01.250Z',
      ),
      usage,
    );

    expect(
      corpus.bashCalls.map((call) => [
        call.command,
        call.seconds,
        call.isSubagent,
        call.session,
      ]),
    ).toEqual([
      ['pnpm test', 4.5, false, 'parent'],
      ['git status', 1.25, true, 'parent'],
    ]);
  });
});
