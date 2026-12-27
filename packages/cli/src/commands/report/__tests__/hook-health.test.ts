import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { emptyCorpus, ingestTranscript } from '../transcript-events.js';
import { computeHookHealth, renderHookHealth } from '../hook-health.js';

const NO_LOG_ROOT = mkdtempSync(join(tmpdir(), 'hook-health-empty-'));

const wrapper =
  '[ -f x ] || { echo "[houserules] guard-bash.mjs missing. Run: npx houserules update" >&2; exit 1; }';

const CHECK_COMMAND =
  '[ -f "$CLAUDE_PROJECT_DIR/.claude/scripts/changeset-check.mjs" ] && exec node "$CLAUDE_PROJECT_DIR/.claude/scripts/changeset-check.mjs" || exit 0';

function attachmentLine(fields: {
  hookName: string;
  exitCode?: number;
  stderr?: string;
  content?: string;
  durationMs?: number;
  sessionId?: string;
}): string {
  return JSON.stringify({
    type: 'attachment',
    sessionId: fields.sessionId,
    attachment: {
      hookName: fields.hookName,
      exitCode: fields.exitCode,
      stderr: fields.stderr,
      content: fields.content,
      durationMs: fields.durationMs,
    },
  });
}

function assistantBashLine(id: string, isSidechain: boolean): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-1',
    isSidechain,
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } },
      ],
    },
  });
}

function assistantReadLine(id: string): string {
  return JSON.stringify({
    type: 'assistant',
    sessionId: 'sess-1',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'Read', input: {} }],
    },
  });
}

function errorLine(id: string, stderr: string): string {
  return JSON.stringify({
    type: 'user',
    sessionId: 'sess-1',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          is_error: true,
          content: `PreToolUse:Bash hook error: [${wrapper}]: ${stderr}`,
        },
      ],
    },
  });
}

function corpusOf(lines: string[]) {
  const corpus = emptyCorpus(['slug']);
  ingestTranscript(corpus, 'slow.jsonl', lines.join('\n'));
  return corpus;
}

function row(command: string, durations: number[]) {
  return durations.map((durationMs) =>
    stopSummaryLine('2.1.327', [{ command, durationMs }]),
  );
}

function render(lines: string[]) {
  const corpus = emptyCorpus(['slug']);
  ingestTranscript(corpus, 'tail.jsonl', lines.join('\n'));
  return computeHookHealth(corpus, NO_LOG_ROOT);
}

function reportForStderr(stderr: string) {
  const corpus = emptyCorpus(['slug']);
  ingestTranscript(
    corpus,
    'a.jsonl',
    attachmentLine({
      hookName: 'PreToolUse:Bash',
      exitCode: 1,
      stderr,
      sessionId: 'sess-1',
    }),
  );
  return computeHookHealth(corpus, NO_LOG_ROOT);
}

function run(
  at: string,
  script: string,
  event: string,
  fields: {
    durationMilliseconds: number;
    exitCode?: number | null;
    hasOutput?: boolean;
    outcome?: string;
  },
): string {
  return JSON.stringify({
    at,
    event,
    script,
    outcome: fields.outcome,
    exitCode: fields.exitCode === undefined ? 0 : fields.exitCode,
    hasOutput: fields.hasOutput ?? false,
    durationMilliseconds: fields.durationMilliseconds,
  });
}

function rewrite(at: string): string {
  return JSON.stringify({
    at,
    event: 'PreToolUse',
    script: 'guard-bash.mjs',
    rewrite: 'zshGlob',
  });
}

function rootWithLogs(current: string[], rotated: string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'hook-health-log-'));
  mkdirSync(join(root, '.claude/state'), { recursive: true });
  writeFileSync(
    join(root, '.claude/state/hook-runs.jsonl'),
    current.join('\n') + '\n',
  );
  writeFileSync(
    join(root, '.claude/state/hook-runs.1.jsonl'),
    rotated.join('\n') + '\n',
  );
  return root;
}

function windowedCorpus() {
  const corpus = emptyCorpus(['slug']);
  corpus.firstTs = Date.parse('2026-11-01T00:00:00.000Z');
  corpus.lastTs = Date.parse('2026-11-10T00:00:00.000Z');
  return corpus;
}

function stopSummaryLine(
  version: string,
  hooks: { command?: string; statusMessage?: string; durationMs?: number }[],
  timestamp?: string,
): string {
  return JSON.stringify({
    type: 'system',
    subtype: 'stop_hook_summary',
    sessionId: 'sess-stop',
    ...(timestamp ? { timestamp } : {}),
    version,
    hookInfos: hooks,
    hookErrors: [],
    preventedContinuation: false,
  });
}

describe('computeHookHealth', () => {
  it('aggregates fires, nonZero, crashes, blocks, and durations per hook', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        durationMs: 10,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        durationMs: 20,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 1,
        stderr:
          "Cannot find module '/x/y.mjs'\n    at Object.<anonymous> (/x/y.mjs:1:1)",
        durationMs: 30,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 2,
        stderr: 'git commit is yours to run',
        sessionId: 'sess-1',
      }),
      attachmentLine({ hookName: 'other-hook', exitCode: 0 }),
      'not json',
    ];

    ingestTranscript(corpus, 'crashy-session.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    const guardBash = report.rows.find((row) => row.hook === 'guard-bash');

    expect(guardBash).toEqual({
      hook: 'guard-bash',
      fires: 4,
      nonZero: 2,
      crashes: 1,
      blocks: 1,
      p50: 20,
      p95: 30,
      max: 30,
    });
  });

  it('sorts rows by fires descending', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'other-hook',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
    ];

    ingestTranscript(corpus, 'sorted.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    expect(report.rows.map((row) => row.hook)).toEqual([
      'guard-bash',
      'other-hook',
    ]);
  });

  it('groups crash signatures and counts them descending', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 1,
        stderr: "Cannot find module '/x/y.mjs'\n    at Object.<anonymous>",
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 1,
        stderr: "Cannot find module '/x/y.mjs'\n    at Object.<anonymous>",
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 1,
        stderr: "Cannot find module '/a/b.mjs'\n    at Object.<anonymous>",
        sessionId: 'sess-1',
      }),
    ];

    ingestTranscript(corpus, 'crashes.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    expect(report.crashSignatures).toEqual([
      { signature: "Cannot find module '/x/y.mjs'", count: 2 },
      { signature: "Cannot find module '/a/b.mjs'", count: 1 },
    ]);
  });

  it('classifies a missing payload-script exit as a crash, not a block', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      attachmentLine({
        hookName: 'Stop',
        exitCode: 1,
        stderr:
          '[houserules] lint-format-fix.mjs missing. Run: npx houserules update',
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'Stop',
        exitCode: 1,
        stderr:
          '[houserules] lint-format-fix.mjs missing. Run: npx houserules update',
        sessionId: 'sess-1',
      }),
    ];

    ingestTranscript(corpus, 'missing-script.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    const stop = report.rows.find((row) => row.hook === 'Stop');
    expect(stop).toMatchObject({ nonZero: 2, crashes: 2, blocks: 0 });
    expect(report.crashSignatures).toEqual([
      { signature: 'missing script: lint-format-fix.mjs', count: 2 },
    ]);
  });

  it('counts Bash tool calls across sessions, sidechain included', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      assistantBashLine('tool-1', false),
      assistantBashLine('tool-2', true),
      assistantReadLine('tool-3'),
    ];

    ingestTranscript(corpus, 'bash-calls.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    expect(report.bashCalls).toBe(2);
  });
});

describe('renderHookHealth', () => {
  it('renders the header, table, scale note, and crash signatures', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        durationMs: 10,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        durationMs: 20,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 1,
        stderr:
          "Cannot find module '/x/y.mjs'\n    at Object.<anonymous> (/x/y.mjs:1:1)",
        durationMs: 30,
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 2,
        stderr: 'git commit is yours to run',
        sessionId: 'sess-1',
      }),
      attachmentLine({
        hookName: 'other-hook',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
      assistantBashLine('tool-1', false),
    ];

    ingestTranscript(corpus, 'render.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);
    const rendered = renderHookHealth(report);

    expect(rendered).toEqual([
      '-- hook health --',
      '',
      '  hook        fires  non-zero  crashes  blocks  p50ms  p95ms  maxms',
      '  ----------  -----  --------  -------  ------  -----  -----  -----',
      '  guard-bash  4      2         1        1       20     30     30   ',
      '  other-hook  1      0         0        0       0      0      0    ',
      '',
      '  (fires counts recorded attachments, which exist only when a hook emitted output.',
      '   For scale: this corpus holds 1 Bash tool calls.)',
      '',
      '  crash signatures:',
      "       1  Cannot find module '/x/y.mjs'",
      '',
      '  Stop hooks: no Stop runs were recorded.',
    ]);
  });

  it('omits the crash signatures section when there are none', () => {
    const corpus = emptyCorpus(['slug']);
    const lines = [
      attachmentLine({
        hookName: 'guard-bash',
        exitCode: 0,
        sessionId: 'sess-1',
      }),
    ];

    ingestTranscript(corpus, 'no-crashes.jsonl', lines.join('\n'));
    const report = computeHookHealth(corpus, NO_LOG_ROOT);
    const rendered = renderHookHealth(report);

    expect(rendered.at(-1)).toBe('  Stop hooks: no Stop runs were recorded.');
    expect(rendered.join('\n')).not.toContain('crash signatures');
  });
});

describe('computeHookHealth from error tool_results', () => {
  it('counts a JSON deny, recorded with no echoed command, as a block and not a crash', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'j.jsonl',
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'sess-1',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'e',
                is_error: true,
                content:
                  'PreToolUse:Bash hook error: Blocked by houserules guard: git stash dumps the list.',
              },
            ],
          },
        }),
        errorLine(
          'f',
          'Blocked by houserules guard: git stash dumps the list.\n',
        ),
      ].join('\n'),
    );

    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    expect(report.rows).toEqual([
      {
        hook: 'PreToolUse:Bash',
        fires: 2,
        nonZero: 2,
        crashes: 0,
        blocks: 2,
        p50: 0,
        p95: 0,
        max: 0,
      },
    ]);
  });

  it('counts crashes under all three notices and a real refusal as a block', () => {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'h.jsonl',
      [
        errorLine(
          'a',
          '[houserules] guard-bash.mjs missing. Run: npx houserules update',
        ),
        errorLine(
          'b',
          '[houserules] guard-bash.mjs is missing, so this call is blocked. Restore it from your terminal: npx houserules update',
        ),
        errorLine(
          'd',
          "[houserules] guard-bash.mjs: this install's generated files are not synced yet. Run your dependency install (npm install, pnpm install, or yarn), or houserules update for a global CLI. This call is blocked until then.",
        ),
        errorLine(
          'c',
          'Blocked by houserules guard: git stash dumps the list.',
        ),
      ].join('\n'),
    );

    const report = computeHookHealth(corpus, NO_LOG_ROOT);

    expect(report.rows).toEqual([
      {
        hook: 'PreToolUse:Bash',
        fires: 4,
        nonZero: 4,
        crashes: 3,
        blocks: 1,
        p50: 0,
        p95: 0,
        max: 0,
      },
    ]);
    expect(report.crashSignatures).toEqual([
      { signature: 'missing script: guard-bash.mjs', count: 3 },
    ]);
  });
});

describe('Stop hook timing from stop_hook_summary records', () => {
  const corpus = emptyCorpus(['slug']);
  ingestTranscript(
    corpus,
    'stop.jsonl',
    [
      stopSummaryLine(
        '2.1.322',
        [
          { command: CHECK_COMMAND, durationMs: 10 },
          { statusMessage: 'Running lint/format auto-fix', durationMs: 200000 },
        ],
        '2026-11-18T10:30:00.000Z',
      ),
      stopSummaryLine('2.1.327', [
        { command: CHECK_COMMAND, durationMs: 20 },
        { statusMessage: 'Running lint:fix + format:fix', durationMs: 50 },
        { statusMessage: 'Some custom hook', durationMs: 5 },
      ]),
      stopSummaryLine('2.1.327', [{ command: CHECK_COMMAND, durationMs: 90 }]),
      stopSummaryLine('2.1.327', [{ command: CHECK_COMMAND }]),
      stopSummaryLine('2.1.327', [{ command: CHECK_COMMAND, durationMs: 40 }]),
    ].join('\n'),
  );
  const report = computeHookHealth(corpus, NO_LOG_ROOT);

  it('names runs by script and computes percentiles on an uneven set', () => {
    expect(report.stopHooks).toEqual([
      // 0 (no durationMs), 10, 20, 40, 90 sorted
      {
        hook: 'changeset-check.mjs',
        runs: 5,
        p50: 20,
        p95: 90,
        max: 90,
        timeouts: 0,
        slowRuns: 0,
      },
      {
        hook: 'lint-format-fix.mjs',
        runs: 2,
        p50: 50,
        p95: 200000,
        max: 200000,
        timeouts: 1,
        slowRuns: 1,
        timedOutRuns: [
          { date: '2026-11-18T10:30:00.000Z', session: 'stop.jsonl' },
        ],
        slowRunList: [
          {
            date: '2026-11-18T10:30:00.000Z',
            session: 'stop.jsonl',
            durationMs: 200000,
          },
        ],
      },
      {
        hook: 'Some custom hook',
        runs: 1,
        p50: 5,
        p95: 5,
        max: 5,
        timeouts: 0,
        slowRuns: 0,
      },
      // per-summary sums: 200010, 75, 90, 0, 40
      {
        hook: '(per Stop total)',
        runs: 5,
        p50: 75,
        p95: 200010,
        max: 200010,
        timeouts: 1,
        slowRuns: 1,
      },
    ]);
  });

  it('renders the table with script basenames only', () => {
    const rendered = renderHookHealth(report).join('\n');
    expect(rendered).toContain(
      'Stop hooks (every stop_hook_summary, quiet runs included):',
    );
    expect(rendered).toContain('changeset-check.mjs');
    expect(rendered).toContain('(per Stop total)');
    expect(rendered).not.toContain('CLAUDE_PROJECT_DIR');
  });

  it('renders nothing for an absent stopHooks and one line for an empty one', () => {
    const base = { rows: [], crashSignatures: [], bashCalls: 0 };
    expect(renderHookHealth(base).join('\n')).not.toContain('Stop');
    expect(renderHookHealth({ ...base, stopHooks: [] }).at(-1)).toBe(
      '  Stop hooks: no Stop runs were recorded.',
    );
  });
});

describe('Stop hook slow run list', () => {
  it('lists only the run over the threshold, with session and date, and none on the total row', () => {
    const report = computeHookHealth(
      corpusOf([
        stopSummaryLine(
          '2.1.327',
          [{ command: 'a.mjs', durationMs: 1500 }],
          '2026-11-18T10:30:00.000Z',
        ),
        stopSummaryLine('2.1.327', [{ command: 'a.mjs', durationMs: 500 }]),
      ]),
      NO_LOG_ROOT,
    );

    expect(report.stopHooks?.[0]?.slowRunList).toEqual([
      {
        date: '2026-11-18T10:30:00.000Z',
        session: 'slow.jsonl',
        durationMs: 1500,
      },
    ]);
    expect(report.stopHooks?.at(-1)?.hook).toBe('(per Stop total)');
    expect(report.stopHooks?.at(-1)?.slowRunList).toBeUndefined();
  });

  it('does not list a run at exactly 1000 ms', () => {
    const report = computeHookHealth(
      corpusOf([
        stopSummaryLine('2.1.327', [{ command: 'a.mjs', durationMs: 1000 }]),
      ]),
      NO_LOG_ROOT,
    );

    expect(report.stopHooks?.[0]?.slowRunList).toBeUndefined();
  });
});

describe('Stop hook tail share', () => {
  it('counts 1001 ms as slow and 1000 ms as not', () => {
    const report = render(row('a.mjs', [1000, 1001, 5]));
    expect(report.stopHooks?.[0]).toMatchObject({ runs: 3, slowRuns: 1 });
  });

  it('renders 26 slow of 531 runs beside a p95 of 40 ms (bimodal tail under 5 percent)', () => {
    const durations = [
      ...Array<number>(26).fill(2000),
      ...Array<number>(505).fill(40),
    ];
    const rendered = renderHookHealth(render(row('a.mjs', durations))).join(
      '\n',
    );
    expect(rendered).toContain('26 (4.90%)');
    expect(rendered).toMatch(/a\.mjs\s+531\s+40\s+40\s+26 \(4\.90%\)/);
  });

  it('renders 28 slow of 553 runs beside a p95 of 2000 ms (unimodal slow)', () => {
    const durations = [
      ...Array<number>(28).fill(2000),
      ...Array<number>(525).fill(1000),
    ];
    const report = render(row('a.mjs', durations));
    expect(report.stopHooks?.[0]).toMatchObject({ runs: 553, slowRuns: 28 });
    expect(renderHookHealth(report).join('\n')).toContain('28 (5.06%)');
  });

  it('renders a hook with no slow runs as 0 (0.00%)', () => {
    const rendered = renderHookHealth(render(row('a.mjs', [1, 2, 3]))).join(
      '\n',
    );
    expect(rendered).toContain('0 (0.00%)');
    expect(rendered).not.toContain('NaN');
  });

  it('renders a row from an older document as an absent marker', () => {
    const rendered = renderHookHealth({
      rows: [],
      crashSignatures: [],
      bashCalls: 0,
      stopHooks: [
        { hook: 'a.mjs', runs: 4, p50: 1, p95: 2, max: 3, timeouts: 0 },
      ],
    }).join('\n');
    expect(rendered).toMatch(/a\.mjs\s+4\s+1\s+2\s+-\s+3\s+0/);
  });
});

describe('hook failures attributed through hook-dispatch.mjs', () => {
  it('names the underlying script for one attribution line', () => {
    const result = reportForStderr(
      '[houserules] hook-dispatch: guard-bash.mjs exited 1\nError: boom\n',
    );
    expect(result.rows.map((row) => [row.hook, row.crashes])).toEqual([
      ['guard-bash.mjs', 1],
    ]);
    expect(result.crashSignatures).toEqual([
      { signature: 'dispatched hook: guard-bash.mjs', count: 1 },
    ]);
  });

  it('counts two attribution lines in one record as two failures', () => {
    const result = reportForStderr(
      [
        '[houserules] hook-dispatch: guard-bash.mjs exited 1',
        'first stderr',
        '[houserules] hook-dispatch: read-guard.mjs timed out after 5s',
        '',
      ].join('\n'),
    );
    expect(
      result.rows
        .map((row) => [row.hook, row.nonZero, row.crashes])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['guard-bash.mjs', 1, 1],
      ['read-guard.mjs', 1, 1],
    ]);
  });

  it('reads each of the five attribution forms', () => {
    const forms = [
      'a.mjs exited 3',
      'b.mjs timed out after 9s',
      'c.mjs failed to start',
      'd.mjs is missing',
      'e.mjs was killed by SIGKILL',
    ];
    const result = reportForStderr(
      forms.map((form) => `[houserules] hook-dispatch: ${form}`).join('\n'),
    );
    expect(result.rows.map((row) => row.hook).sort()).toEqual([
      'a.mjs',
      'b.mjs',
      'c.mjs',
      'd.mjs',
      'e.mjs',
    ]);
  });

  it('leaves a record without attribution lines under its own hook name', () => {
    const result = reportForStderr('plain failure');
    expect(result.rows.map((row) => row.hook)).toEqual(['PreToolUse:Bash']);
  });
});

describe('computeHookHealth from the dispatcher run log', () => {
  const root = rootWithLogs(
    [
      run('2026-11-02T10:00:00.000Z', 'changeset-check.mjs', 'Stop', {
        durationMilliseconds: 100,
      }),
      run('2026-11-02T10:01:00.000Z', 'changeset-check.mjs', 'Stop', {
        durationMilliseconds: 300,
      }),
      run('2026-11-02T10:02:00.000Z', 'changeset-check.mjs', 'Stop', {
        durationMilliseconds: 200,
      }),
      run('2026-11-02T10:03:00.000Z', 'changeset-check.mjs', 'Stop', {
        exitCode: 2,
        hasOutput: true,
        durationMilliseconds: 1000,
      }),
      'not json {',
      run('2026-10-01T10:00:00.000Z', 'changeset-check.mjs', 'Stop', {
        durationMilliseconds: 9999,
      }),
      ...[10, 20, 30, 40].map((ms, index) =>
        run(`2026-11-03T10:0${index}:00.000Z`, 'guard-bash.mjs', 'PreToolUse', {
          durationMilliseconds: ms,
        }),
      ),
    ],
    [
      run('2026-11-02T09:00:00.000Z', 'changeset-check.mjs', 'Stop', {
        exitCode: 0,
        hasOutput: true,
        durationMilliseconds: 3000,
      }),
    ],
  );

  it('yields two Stop path rows and one guard row, dropping malformed and out-of-window lines', () => {
    const report = computeHookHealth(windowedCorpus(), root);

    expect(report.runLog).toEqual({
      stopScripts: [
        {
          script: 'changeset-check.mjs',
          runs: 5,
          medianMilliseconds: 300,
          p95Milliseconds: 3000,
        },
      ],
      stopPaths: [
        {
          script: 'changeset-check.mjs',
          path: 'clean',
          runs: 3,
          medianMilliseconds: 200,
          totalSeconds: 0.6,
        },
        {
          script: 'changeset-check.mjs',
          path: 'dirty',
          runs: 2,
          medianMilliseconds: 1000,
          totalSeconds: 4,
        },
      ],
      guard: { runs: 4, medianMilliseconds: 20, totalSeconds: 0.1 },
    });
  });

  it('renders the Stop path table and the guard duration table', () => {
    const text = renderHookHealth(
      computeHookHealth(windowedCorpus(), root),
    ).join('\n');

    expect(text).toContain('Stop hook paths:');
    expect(text).toContain('Bash guard duration:');
    expect(text).toMatch(/changeset-check\.mjs\s+dirty\s+2\s+1000\s+4/);
  });

  it('reads two zsh glob rewrite records as zshGlobRewrites 2, leaving guard timing unchanged, and prints the count', () => {
    const rewriteRoot = rootWithLogs(
      [
        run('2026-11-03T10:00:00.000Z', 'guard-bash.mjs', 'PreToolUse', {
          durationMilliseconds: 10,
        }),
        rewrite('2026-11-03T10:00:01.000Z'),
        rewrite('2026-11-04T10:00:01.000Z'),
        rewrite('2026-10-01T10:00:01.000Z'),
      ],
      [],
    );

    const report = computeHookHealth(windowedCorpus(), rewriteRoot);

    expect(report.runLog?.zshGlobRewrites).toBe(2);
    expect(report.runLog?.guard).toEqual({
      runs: 1,
      medianMilliseconds: 10,
      totalSeconds: 0,
    });
    expect(renderHookHealth(report).join('\n')).toContain(
      'Bash guard zsh glob rewrites: 2',
    );
  });

  it('leaves zshGlobRewrites absent when the log holds no rewrite record', () => {
    const report = computeHookHealth(windowedCorpus(), root);

    expect(report.runLog && 'zshGlobRewrites' in report.runLog).toBe(false);
  });

  it('omits runLog when the root has no log', () => {
    const report = computeHookHealth(windowedCorpus(), NO_LOG_ROOT);

    expect('runLog' in report).toBe(false);
    expect(renderHookHealth(report).join('\n')).not.toContain(
      'Stop hook paths:',
    );
  });
});

describe('Stop hook scripts from the dispatcher run log', () => {
  const root = rootWithLogs(
    [
      ...[900, 100, 500, 300].map((ms, index) =>
        run(`2026-11-02T10:0${index}:00.000Z`, 'format.mjs', 'Stop', {
          outcome: 'exited',
          durationMilliseconds: ms,
        }),
      ),
      run('2026-11-02T10:05:00.000Z', 'verify.mjs', 'Stop', {
        outcome: 'exited',
        durationMilliseconds: 2000,
      }),
      run('2026-11-02T10:06:00.000Z', 'verify.mjs', 'Stop', {
        outcome: 'timeout',
        exitCode: null,
        durationMilliseconds: 120_004.4,
      }),
      run('2026-11-02T10:07:00.000Z', 'verify.mjs', 'Stop', {
        outcome: 'signal',
        exitCode: null,
        durationMilliseconds: 7000,
      }),
      run('2026-11-02T10:08:00.000Z', 'older.mjs', 'Stop', {
        exitCode: null,
        durationMilliseconds: 40,
      }),
      run('2026-11-02T10:09:00.000Z', 'guard-read.mjs', 'PreToolUse', {
        outcome: 'timeout',
        exitCode: null,
        durationMilliseconds: 60,
      }),
    ],
    [],
  );
  const report = computeHookHealth(windowedCorpus(), root);

  it('counts a timeout only where the outcome says so, and none for a script with no outcomes', () => {
    expect(report.runLog?.stopScripts).toEqual([
      {
        script: 'format.mjs',
        runs: 4,
        medianMilliseconds: 300,
        p95Milliseconds: 900,
        timeouts: 0,
      },
      {
        script: 'older.mjs',
        runs: 1,
        medianMilliseconds: 40,
        p95Milliseconds: 40,
      },
      {
        script: 'verify.mjs',
        runs: 3,
        medianMilliseconds: 7000,
        p95Milliseconds: 120_004.4,
        timeouts: 1,
      },
    ]);
  });

  it('renders whole milliseconds, and a dash where timeouts are unknown', () => {
    const text = renderHookHealth(report).join('\n');

    expect(text).toMatch(/format\.mjs\s+4\s+300\s+900\s+0/);
    expect(text).toMatch(/verify\.mjs\s+3\s+7000\s+120004\s+1/);
    expect(text).toMatch(/older\.mjs\s+1\s+40\s+40\s+-/);
  });

  it('renders a run log exported before the per-script rows existed', () => {
    const { stopScripts: _dropped, ...olderRunLog } = report.runLog!;

    const text = renderHookHealth({ ...report, runLog: olderRunLog }).join(
      '\n',
    );

    expect(text).not.toContain('Stop hook scripts:');
    expect(text).toContain('Stop hook paths:');
  });
});

describe('a dispatched Stop hook attributed through the run log', () => {
  const root = mkdtempSync(join(tmpdir(), 'hook-health-dispatch-'));
  mkdirSync(join(root, '.claude/state'), { recursive: true });
  writeFileSync(
    join(root, '.claude/state/hook-runs.jsonl'),
    JSON.stringify({
      at: '2026-11-02T10:00:00.000Z',
      event: 'Stop',
      script: 'stop-check.mjs',
      exitCode: 0,
      hasOutput: false,
      durationMilliseconds: 50,
    }) + '\n',
  );
  const dispatcherCommand =
    '[ -f "$CLAUDE_PROJECT_DIR/.claude/scripts/hook-dispatch.mjs" ] && exec node "$CLAUDE_PROJECT_DIR/.claude/scripts/hook-dispatch.mjs" Stop || exit 0';

  function report() {
    const corpus = emptyCorpus(['slug']);
    ingestTranscript(
      corpus,
      'stop.jsonl',
      stopSummaryLine('2.1.327', [
        { command: dispatcherCommand, durationMs: 60 },
      ]),
    );
    return computeHookHealth(corpus, root);
  }

  it('names stop-check.mjs, not the dispatcher, in the Stop hooks table', () => {
    const rendered = renderHookHealth(report()).join('\n');

    expect(report().stopHooks?.map((row) => row.hook)).toEqual([
      'stop-check.mjs',
      '(per Stop total)',
    ]);
    expect(rendered).toContain('stop-check.mjs');
    expect(rendered).not.toContain('hook-dispatch.mjs');
  });
});
