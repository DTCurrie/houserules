import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ABLATION_IDS,
  KIND_NAMES,
  RULE_IDS,
  classify,
  readAgentType,
  summarize,
} from '../gather/waste-audit.ts';
import type { WasteAuditDocument } from '../gather/waste-audit.ts';

const SCRIPT = fileURLToPath(
  new URL('../gather/waste-audit.ts', import.meta.url),
);

const MODEL = 'claude-sonnet-5-5-20261001';
const BASE = Date.parse('2026-11-20T00:00:00Z');
const USAGE = { input_tokens: 1_000_000, output_tokens: 100_000 };

const MILLISECONDS_PER_SECOND = 1000;
let toolUseCounter = 0;

const keepaliveLine = readFileSync(
  new URL(
    '../../../../cli/payload/agents/phase-orchestrator.md',
    import.meta.url,
  ),
  'utf8',
)
  .split('\n')
  .find((line) => line.startsWith('i=0; while'));

const keepaliveLoop =
  'i=0; while [ "$i" -lt 54 ]; do sleep 5; i=$((i+1)); done';

type Json = Record<string, unknown>;
type KindEntry = WasteAuditDocument['kinds'][number];
type Measure = (
  text: string,
  fileName: string,
  rules: readonly string[],
) => number;

interface CallSpec {
  name: string;
  input: Json;
  output: string;
}

type Entry =
  | { calls: CallSpec[]; split?: boolean }
  | { note: string; isMeta?: boolean }
  | { textOnly: true }
  | { boundary: true };
function iso(seconds: number): string {
  return new Date(BASE + seconds * MILLISECONDS_PER_SECOND).toISOString();
}

function userRecord(seconds: number, content: unknown): Json {
  return {
    type: 'user',
    timestamp: iso(seconds),
    message: { role: 'user', content },
  };
}

function assistantRecord(
  seconds: number,
  id: string,
  blocks: Json[],
  usage: Json,
): Json {
  return {
    type: 'assistant',
    timestamp: iso(seconds),
    message: { id, model: MODEL, role: 'assistant', content: blocks, usage },
  };
}

function call(name: string, input: Json, output = 'ok'): CallSpec {
  return {
    name,
    input,
    output,
  };
}
function step(...calls: CallSpec[]): Entry {
  return { calls };
}
function splitStep(...calls: CallSpec[]): Entry {
  return { calls, split: true };
}
function note(text: string): Entry {
  return { note: text };
}
function metaNote(text: string): Entry {
  return { note: text, isMeta: true };
}
function textOnly(): Entry {
  return { textOnly: true };
}
function boundary(): Entry {
  return { boundary: true };
}

function kindOf(result: WasteAuditDocument, kind: string): KindEntry {
  const found = result.kinds.find((entry) => entry.kind === kind);
  if (!found) throw new Error(`no ${kind} entry in the document`);
  return found;
}

function isWasteAuditDocument(value: unknown): value is WasteAuditDocument {
  return (
    typeof value === 'object' &&
    value !== null &&
    'schema' in value &&
    typeof value.schema === 'string' &&
    'sessions' in value &&
    typeof value.sessions === 'number' &&
    'totals' in value &&
    typeof value.totals === 'object' &&
    'bashWall' in value &&
    typeof value.bashWall === 'object' &&
    'kinds' in value &&
    Array.isArray(value.kinds)
  );
}

function parseAudit(stdout: string): WasteAuditDocument {
  const parsed: unknown = JSON.parse(stdout);
  if (!isWasteAuditDocument(parsed))
    throw new Error(`not a waste-audit document: ${stdout}`);
  return parsed;
}

function transcript(
  firstText: string,
  steps: Entry[],
  usage: Json = USAGE,
): string {
  const records: Json[] = [userRecord(0, firstText)];
  for (const [index, entry] of steps.entries()) {
    const seconds = 2 * index + 1;
    const id = `msg_${index}`;
    if ('note' in entry) {
      const record = userRecord(seconds + 1, entry.note);
      records.push(entry.isMeta ? { ...record, isMeta: true } : record);
      continue;
    }
    if ('boundary' in entry) {
      records.push({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: iso(seconds),
      });
      continue;
    }
    if ('textOnly' in entry) {
      records.push(
        assistantRecord(seconds, id, [{ type: 'text', text: 'done' }], usage),
      );
      continue;
    }
    const uses: Json[] = [];
    for (const spec of entry.calls) {
      uses.push({
        type: 'tool_use',
        id: `toolu_${(toolUseCounter += 1)}`,
        name: spec.name,
        input: spec.input,
      });
    }
    if (entry.split)
      for (const use of uses)
        records.push(assistantRecord(seconds, id, [use], usage));
    else records.push(assistantRecord(seconds, id, uses, usage));
    const results: Json[] = [];
    for (const [i, use] of uses.entries()) {
      results.push({
        type: 'tool_result',
        tool_use_id: use.id,
        content: entry.calls[i]!.output,
      });
    }
    records.push(userRecord(seconds + 1, results));
  }
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

function reads(count: number, prefix = 'f'): Entry[] {
  return Array.from({ length: count }, (_, i) =>
    step(call('Read', { file_path: `/r/${prefix}${i}.ts` })),
  );
}

function withFirstRecordFields(text: string, fields: Json): string {
  const [first, ...rest] = text.split('\n');
  const parsed: unknown = JSON.parse(first ?? '');
  if (typeof parsed !== 'object' || parsed === null)
    throw new Error('the first record is not an object');
  return [JSON.stringify({ ...parsed, ...fields }), ...rest].join('\n');
}

function toText(records: Json[]): string {
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

function stampDirectories(text: string, directories: string[]): string {
  let next = 0;
  const records = text
    .trim()
    .split('\n')
    .map((line) => {
      const record: unknown = JSON.parse(line);
      if (typeof record !== 'object' || record === null)
        throw new Error(`not a record: ${line}`);
      if (!('type' in record) || record.type !== 'assistant') return record;
      return { ...record, cwd: directories[next++] };
    });
  return records.map((record) => JSON.stringify(record)).join('\n') + '\n';
}

function countRerunsAcross(commands: string[], directories: string[]): number {
  const steps = commands.map((command) => step(call('Bash', { command })));
  const text = stampDirectories(transcript('hi', steps), directories);
  return episodes(text, 'rerun-unchanged').count;
}

function lateStampedText(): string {
  return toText([
    userRecord(0, 'hi'),
    assistantRecord(
      1,
      'msg_1',
      [
        {
          type: 'tool_use',
          id: 'tl1',
          name: 'Read',
          input: { file_path: '/r/a.ts' },
        },
      ],
      USAGE,
    ),
    userRecord(2, [{ type: 'tool_result', tool_use_id: 'tl1', content: 'ok' }]),
    { type: 'api-request', timestamp: iso(3) },
    { type: 'attachment', timestamp: iso(60) },
    assistantRecord(
      61,
      'msg_2',
      [
        {
          type: 'tool_use',
          id: 'tl2',
          name: 'Read',
          input: { file_path: '/r/b.ts' },
        },
      ],
      USAGE,
    ),
    userRecord(62, [
      { type: 'tool_result', tool_use_id: 'tl2', content: 'ok' },
    ]),
  ]);
}

function resumedCallText(leadRecord: Json): string {
  return toText([
    userRecord(0, 'hi'),
    leadRecord,
    assistantRecord(
      3605,
      'msg_r',
      [
        {
          type: 'tool_use',
          id: 'tr1',
          name: 'Read',
          input: { file_path: '/r/a.ts' },
        },
      ],
      USAGE,
    ),
    userRecord(3610, [
      { type: 'tool_result', tool_use_id: 'tr1', content: 'ok' },
    ]),
  ]);
}

function episodes(
  text: string,
  kind: string,
  fileName = '/t/session.jsonl',
): KindEntry {
  return kindOf(summarize([classify(text, fileName)]), kind);
}

function assertNone(text: string, kind: string, fileName?: string): void {
  const found = episodes(text, kind, fileName);
  assert.equal(found.count, 0);
  assert.equal(found.calls, 0);
  assert.deepEqual(found.pointers, []);
}

function emptyRecursive(command: string): CallSpec {
  return call('Bash', { command }, '(Bash completed with no output)');
}
function grepWithMatches(command: string): CallSpec {
  return call('Bash', { command }, 'packages/a.ts:3: needle');
}

function grepCalls(count: number): Entry[] {
  return Array.from({ length: count }, (_, i) =>
    step(call('Grep', { pattern: `p${i}` })),
  );
}

function resumedWall(leadRecord: Json): number {
  return summarize([classify(resumedCallText(leadRecord), '/t/resumed.jsonl')])
    .totals.wallSeconds;
}

function summaryOf(
  text: string,
  fileName: string,
  rules: readonly string[],
): WasteAuditDocument {
  return summarize([classify(text, fileName, null, new Set(rules))]);
}
function countOf(kind: string): Measure {
  return (text, fileName, rules) =>
    kindOf(summaryOf(text, fileName, rules), kind).count;
}
function callsOf(kind: string): Measure {
  return (text, fileName, rules) =>
    kindOf(summaryOf(text, fileName, rules), kind).calls;
}
const totalWall: Measure = (text, fileName, rules) =>
  summaryOf(text, fileName, rules).totals.wallSeconds;
if (keepaliveLine === undefined)
  throw new Error('phase-orchestrator.md has no keepalive line');
const keepaliveCommand = keepaliveLine.replace(
  '<sub-plan>',
  '.claude/plans/x/phase-3-plan-lint-checks.md',
);

describe('rerun-unchanged', () => {
  const pnpmTest = call('Bash', { command: 'pnpm test' });

  it('matches a repeated check command with no write between, ignoring whitespace', () => {
    const text = transcript(
      'hi',
      [pnpmTest, call('Bash', { command: 'pnpm   test\n' })].map((spec) =>
        step(spec),
      ),
    );
    const found = episodes(text, 'rerun-unchanged');
    assert.equal(found.count, 1);
    assert.equal(found.calls, 1);
    assert.equal(found.costUsd, 3);
    assert.equal(found.wallSeconds, 2);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:4']);
  });

  it('rejects a rerun after an Edit', () => {
    const text = transcript('hi', [
      step(pnpmTest),
      step(call('Edit', { file_path: '/r/a.ts' })),
      step(pnpmTest),
    ]);
    assertNone(text, 'rerun-unchanged');
  });

  const bashEdits = {
    'a python3 heredoc that writes':
      "python3 - <<'EOF'\nopen('a.txt','w').write('x')\nEOF",
    'a node heredoc that writes':
      "node - <<'EOF'\nrequire('fs').writeFileSync('a','x')\nEOF",
    'sed -i': "sed -i '' 's/a/b/' a.ts",
    'cat redirected to a file': "cat > a.txt <<'EOF'\nx\nEOF",
    'a > redirect': 'echo x > a.txt',
    'a >> redirect': 'echo x >> a.txt',
    tee: 'echo x | tee a.txt',
    'perl -i': "perl -i -pe 's/a/b/' a.ts",
    mv: 'mv a.txt b.txt',
    cp: 'cp a.txt b.txt',
  };
  for (const [label, command] of Object.entries(bashEdits))
    it(`rejects a rerun after a Bash call that edits a file with ${label}`, () => {
      assertNone(
        transcript('hi', [
          step(pnpmTest),
          step(call('Bash', { command })),
          step(pnpmTest),
        ]),
        'rerun-unchanged',
      );
    });

  it('still matches a rerun after Bash reads that do not edit', () => {
    const found = episodes(
      transcript('hi', [
        step(pnpmTest),
        step(call('Bash', { command: 'cat a.txt' })),
        step(call('Bash', { command: 'grep -n x a.ts 2>&1 | head' })),
        step(call('Bash', { command: 'ls > /dev/null' })),
        step(pnpmTest),
      ]),
      'rerun-unchanged',
    );
    assert.equal(found.count, 1);
  });

  const bashReads = {
    'a sed -n read followed by a later token holding -…i…': [
      "sed -n '1,5p' a.ts | grep -i x",
      "sed -n '1,5p' packages/plugin-testing/README.md",
      "sed -n '1,5p' a.ts\ngrep -i x a.ts",
    ],
    'a redirect to a path under /tmp': [
      'ls > /tmp/out.txt',
      'ls >> /private/tmp/claude/out.txt',
      'ls > "/tmp/out.txt"',
    ],
    'a quoted => that is no redirect': [
      "grep -n '=>' a.ts",
      'grep -n "(x) => x" a.ts',
    ],
  };
  for (const [label, commands] of Object.entries(bashReads))
    it(`still matches a rerun after ${label}`, () => {
      const counts = commands.map(
        (command) =>
          episodes(
            transcript('hi', [
              step(pnpmTest),
              step(call('Bash', { command })),
              step(pnpmTest),
            ]),
            'rerun-unchanged',
          ).count,
      );

      assert.deepEqual(
        counts,
        commands.map(() => 1),
      );
    });

  it('rejects a rerun after sed -i on a repo file or a redirect into a repo path', () => {
    const commands = [
      "sed -i 's/a/b/' packages/cli/src/plan.ts",
      "sed -n -i '1,5p' src/a.ts",
      "sed -e 's/a;b/c/' -i src/a.ts",
      "sed 's/a/b/' --in-place src/a.ts",
      'echo x > packages/internal/out.txt',
      'echo x >> ./tmp/out.txt',
    ];

    const counts = commands.map(
      (command) =>
        episodes(
          transcript('hi', [
            step(pnpmTest),
            step(call('Bash', { command })),
            step(pnpmTest),
          ]),
          'rerun-unchanged',
        ).count,
    );

    assert.deepEqual(
      counts,
      commands.map(() => 0),
    );
  });

  it('rejects a repeated command that is not a check', () => {
    const ls = call('Bash', { command: 'ls -la' });
    assertNone(transcript('hi', [step(ls), step(ls)]), 'rerun-unchanged');
  });

  it('rejects a run after an attempt the auto mode classifier blocked', () => {
    const blocked = call(
      'Bash',
      { command: 'pnpm --filter @houserules/cli test' },
      'The server-side auto mode classifier gave no verdict (error), so auto mode cannot determine the safety of Bash. You may try the action again once, as-is.',
    );
    const text = transcript('hi', [
      step(blocked),
      step(call('Bash', { command: 'pnpm --filter @houserules/cli test' })),
    ]);

    assertNone(text, 'rerun-unchanged');
  });

  it('rejects two identical keepalive launches in the background', () => {
    const launch = call('Bash', {
      command: keepaliveCommand,
      run_in_background: true,
    });

    assertNone(
      transcript('hi', [step(launch), step(launch)]),
      'rerun-unchanged',
    );
  });

  it('rejects two identical keepalive launches wrapped in run-bounded.mjs in the background', () => {
    const launch = call('Bash', {
      command: `node /r/.claude/scripts/run-bounded.mjs --timeout-ms 330000 -- '${keepaliveCommand}'`,
      run_in_background: true,
    });

    assertNone(
      transcript('hi', [step(launch), step(launch)]),
      'rerun-unchanged',
    );
  });

  it('still matches two identical keepalive commands run in the foreground', () => {
    const launch = call('Bash', { command: keepaliveCommand });

    const found = episodes(
      transcript('hi', [step(launch), step(launch)]),
      'rerun-unchanged',
    );

    assert.equal(found.count, 1);
  });

  const boundedChecks = {
    'one flag': "--tag x/1 -- 'pnpm test'",
    'no flags': "-- 'pnpm test'",
    'two flags': "--tag x/1 --timeout-ms 600000 -- 'pnpm test'",
    'a double-quoted command': '--tag x/1 -- "pnpm test"',
    'an unquoted command': '--tag x/1 -- pnpm test',
    "the guard's escaped single quote":
      "--tag x/1 -- 'pnpm test -- -t '\\''rerun'\\'''",
  };
  for (const [label, args] of Object.entries(boundedChecks))
    it(`matches two identical background check launches wrapped in run-bounded.mjs with ${label}`, () => {
      const launch = call('Bash', {
        command: `node .claude/scripts/run-bounded.mjs ${args}`,
        run_in_background: true,
      });

      const found = episodes(
        transcript('hi', [step(launch), step(launch)]),
        'rerun-unchanged',
      );

      assert.equal(found.count, 1);
    });

  it('matches a wrapped check launch after the same bare check', () => {
    const wrapped = call('Bash', {
      command: "node .claude/scripts/run-bounded.mjs --tag x/1 -- 'pnpm test'",
      run_in_background: true,
    });

    const found = episodes(
      transcript('hi', [step(pnpmTest), step(wrapped)]),
      'rerun-unchanged',
    );

    assert.equal(found.count, 1);
  });

  const bounded = 'node .claude/scripts/run-bounded.mjs --tag x/1 --';
  const directoryPrefixes = {
    'a bare directory': 'cd /r &&',
    'a single-quoted directory': "cd '/r' &&",
    'a double-quoted directory': 'cd "/r" &&',
  };
  for (const [label, prefix] of Object.entries(directoryPrefixes))
    it(`matches a bare check after a wrapped launch behind a cd to ${label}`, () => {
      const count = countRerunsAcross(
        [`${prefix} ${bounded} 'pnpm test'`, 'pnpm test'],
        ['/r', '/r'],
      );

      assert.equal(count, 1);
    });

  it('matches a check behind a cd and the bare check run from that directory', () => {
    const count = countRerunsAcross(
      ['cd /r/ && pnpm test', 'pnpm test'],
      ['/elsewhere', '/r'],
    );

    assert.equal(count, 1);
  });

  it('rejects the same check run from two directories', () => {
    const count = countRerunsAcross(
      ['pnpm test', 'pnpm test'],
      ['/r/a', '/r/b'],
    );

    assert.equal(count, 0);
  });

  it('rejects the same wrapped check behind a cd to two directories', () => {
    const count = countRerunsAcross(
      [
        `cd /r/a && ${bounded} 'pnpm test'`,
        `cd /r/b && ${bounded} 'pnpm test'`,
      ],
      ['/r', '/r'],
    );

    assert.equal(count, 0);
  });

  it("resolves a relative cd against the record's cwd", () => {
    const count = countRerunsAcross(
      ['cd pkg && pnpm test', 'pnpm test'],
      ['/r', '/r/pkg'],
    );

    assert.equal(count, 1);
  });

  it('resolves a cd inside the wrapped command', () => {
    const count = countRerunsAcross(
      [`${bounded} 'cd pkg && pnpm test'`, 'pnpm test'],
      ['/r', '/r/pkg'],
    );

    assert.equal(count, 1);
  });

  it('rejects two identical keepalive launches behind a cd in the background', () => {
    const launch = call('Bash', {
      command: `cd /r && ${bounded} '${keepaliveCommand}'`,
      run_in_background: true,
    });

    assertNone(
      transcript('hi', [step(launch), step(launch)]),
      'rerun-unchanged',
    );
  });

  it('rejects two identical wrapped launches of a command that is not a check', () => {
    const launch = call('Bash', {
      command: "node .claude/scripts/run-bounded.mjs --tag x/1 -- 'ls -la'",
      run_in_background: true,
    });

    assertNone(
      transcript('hi', [step(launch), step(launch)]),
      'rerun-unchanged',
    );
  });
});

describe('reread-unchanged', () => {
  const readA = call('Read', { file_path: '/r/a.ts', offset: 10, limit: 50 });

  it('matches a Read with the same path, offset, and limit', () => {
    const text = transcript('hi', [
      step(readA),
      step(call('Read', { file_path: '/r/b.ts' })),
      step(readA),
    ]);
    const found = episodes(text, 'reread-unchanged');
    assert.equal(found.count, 1);
    assert.equal(found.calls, 1);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:6']);
  });

  it('rejects a different range and a Read after an Edit to the same path', () => {
    const otherRange = call('Read', {
      file_path: '/r/a.ts',
      offset: 60,
      limit: 50,
    });
    assertNone(
      transcript('hi', [step(readA), step(otherRange)]),
      'reread-unchanged',
    );
    assertNone(
      transcript('hi', [
        step(readA),
        step(call('Edit', { file_path: '/r/a.ts' })),
        step(readA),
      ]),
      'reread-unchanged',
    );
  });

  it('rejects a Read repeated across a compaction boundary', () => {
    const text = transcript('hi', [step(readA), boundary(), step(readA)]);

    assertNone(text, 'reread-unchanged');
  });

  it('rejects a background task output file read twice with no write', () => {
    const readOutput = call('Read', {
      file_path: '/private/tmp/claude-501/proj/tasks/b7f3k2.output',
    });

    const text = transcript('hi', [step(readOutput), step(readOutput)]);

    assertNone(text, 'reread-unchanged');
  });

  it('still matches a plain path read twice with no boundary between', () => {
    const readPlain = call('Read', { file_path: '/r/plain.ts' });

    const found = episodes(
      transcript('hi', [step(readPlain), step(readPlain)]),
      'reread-unchanged',
    );

    assert.equal(found.count, 1);
  });
});

describe('ask-to-act-gap', () => {
  const edit = call('Edit', { file_path: '/r/a.ts' });

  it('matches eight calls between a request and the first edit, with a split parallel request', () => {
    const text = transcript('please fix the parser', [
      splitStep(
        call('Read', { file_path: '/r/p.ts' }),
        call('Read', { file_path: '/r/q.ts' }),
      ),
      ...reads(6),
      step(edit),
    ]);
    const found = episodes(text, 'ask-to-act-gap');
    assert.equal(found.count, 1);
    assert.equal(found.calls, 8);
    assert.equal(found.costUsd, 21);
    assert.equal(found.wallSeconds, 14);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:2']);
  });

  it('rejects the same sequence in a subagent transcript, where the first message is a brief', () => {
    const text = transcript('please fix the parser', [...reads(8), step(edit)]);

    assert.equal(episodes(text, 'ask-to-act-gap').count, 1);
    assertNone(text, 'ask-to-act-gap', '/p/sess/subagents/agent-1.jsonl');
  });

  it('counts calls covered by a plan-project fire once, under plan-read-before-write', () => {
    const text = transcript('please create the plan', [
      step(call('Skill', { skill: 'plan-project' })),
      ...reads(10),
      step(call('Write', { file_path: '/r/.claude/plans/x/PLAN.md' })),
    ]);

    assert.equal(episodes(text, 'plan-read-before-write').calls, 10);
    assertNone(text, 'ask-to-act-gap');
  });

  it('rejects a seven-call gap and a message that asks no change', () => {
    assertNone(
      transcript('please fix the parser', [
        splitStep(
          call('Read', { file_path: '/r/p.ts' }),
          call('Read', { file_path: '/r/q.ts' }),
        ),
        ...reads(5),
        step(edit),
      ]),
      'ask-to-act-gap',
    );
    assertNone(
      transcript('what does the parser do?', [...reads(8), step(edit)]),
      'ask-to-act-gap',
    );
  });

  it('rejects a gap that a later user message interrupts', () => {
    assertNone(
      transcript('please fix the parser', [
        ...reads(5),
        note('what does it do?'),
        ...reads(5),
        step(edit),
      ]),
      'ask-to-act-gap',
    );
  });

  it('rejects a compaction summary flagged isCompactSummary as the ask', () => {
    const text = withFirstRecordFields(
      transcript('Summary: the user asked to fix the parser.', [
        ...reads(10),
        step(edit),
      ]),
      { isCompactSummary: true },
    );

    assertNone(text, 'ask-to-act-gap');
  });

  it('rejects a continuation opener as the ask', () => {
    const text = transcript(
      'This session is being continued from a previous conversation that ran out of context. The user asked to fix the parser.',
      [...reads(10), step(edit)],
    );

    assertNone(text, 'ask-to-act-gap');
  });

  it('still matches a plain fix ask before ten reads and an edit', () => {
    const found = episodes(
      transcript('fix it', [...reads(10), step(edit)]),
      'ask-to-act-gap',
    );

    assert.equal(found.count, 1);
  });

  it('skips a headless transcript and counts the same records from the cli', () => {
    const text = transcript('fix it', [...reads(10), step(edit)]);
    const headless = withFirstRecordFields(text, { entrypoint: 'sdk-cli' });
    const interactive = withFirstRecordFields(text, { entrypoint: 'cli' });

    assertNone(headless, 'ask-to-act-gap');
    assert.equal(episodes(interactive, 'ask-to-act-gap').count, 1);
  });

  it('ends the gap at a Bash call only when it edits a file outside scratch space', () => {
    const cases: [string, boolean][] = [
      ['sed -n 1,5p a.ts | grep --include=x b', false],
      ["ls | sed -E 's/a/b/'", false],
      ['ls > /tmp/x.log', false],
      ['grep "a => b" f', false],
      ["sed -i '' s/a/b/ f", true],
      ['echo x > "src/a.ts"', true],
      ["python3 - <<'EOF'\nopen('a', 'w').write('x')\nEOF", true],
    ];
    for (const [command, endsGap] of cases) {
      const text = transcript('fix it', [
        ...reads(5),
        step(call('Bash', { command })),
        ...reads(5, 'after'),
        step(edit),
      ]);

      const found = episodes(text, 'ask-to-act-gap');

      assert.equal(found.count, endsGap ? 0 : 1, command);
    }
  });

  it('rejects a gap that a compaction boundary interrupts', () => {
    const text = transcript('fix it', [
      ...reads(5, 'before'),
      boundary(),
      ...reads(5, 'after'),
      step(edit),
    ]);

    assertNone(text, 'ask-to-act-gap');
  });
});

describe('acceptance-rerun-after-report', () => {
  const dispatch = call('Agent', { prompt: 'do it' });
  const acceptance = 'pnpm --filter @houserules/cli test';
  const report = `SLICE 1: DONE\nAcceptance\n$ ${acceptance}\n12 passed`;

  it('matches commands quoted in an Agent result and in a task notification', () => {
    const text = transcript('hi', [
      step({ ...dispatch, output: report }),
      step(call('Bash', { command: acceptance })),
      note(
        '<task-notification>ran `node scripts/verify-all.mjs` ok</task-notification>',
      ),
      step(call('Bash', { command: 'node scripts/verify-all.mjs' })),
    ]);
    const found = episodes(text, 'acceptance-rerun-after-report');
    assert.equal(found.count, 2);
    assert.equal(found.calls, 2);
    assert.equal(found.costUsd, 6);
    assert.deepEqual(found.pointers, [
      '/t/session.jsonl:4',
      '/t/session.jsonl:7',
    ]);
  });

  it('rejects a command run after a new dispatch or one the report never quoted', () => {
    assertNone(
      transcript('hi', [
        step({ ...dispatch, output: report }),
        step(dispatch),
        step(call('Bash', { command: acceptance })),
      ]),
      'acceptance-rerun-after-report',
    );
    assertNone(
      transcript('hi', [
        step({ ...dispatch, output: report }),
        step(call('Bash', { command: 'pnpm --filter @houserules/api test' })),
      ]),
      'acceptance-rerun-after-report',
    );
  });

  it('matches a compound command whose text before a grep filter sits in the report', () => {
    const compound = `cd /r && ${acceptance}`;
    const text = transcript('hi', [
      step({
        ...dispatch,
        output: `SLICE 1: DONE\nAcceptance\n$ ${compound}\n12 passed`,
      }),
      step(call('Bash', { command: `${compound} | grep -E "pass|fail"` })),
    ]);

    const found = episodes(text, 'acceptance-rerun-after-report');

    assert.equal(found.count, 1);
  });

  it('matches a command quoted in a meta hand-back message', () => {
    const text = transcript('hi', [
      metaNote(
        `Another Claude session sent a message.\n<agent-message>[Subagent hand-back]\n${report}\n</agent-message>`,
      ),
      step(call('Bash', { command: acceptance })),
    ]);

    const found = episodes(text, 'acceptance-rerun-after-report');

    assert.equal(found.count, 1);
  });

  it('matches a rerun with a different tail after a failing run that named no test', () => {
    const text = transcript('hi', [
      step(
        call(
          'Bash',
          { command: `${acceptance} | tail -5` },
          'Exit code 1\nℹ tests 3\nℹ fail 1',
        ),
      ),
      step(call('Bash', { command: `${acceptance} | tail -40` })),
    ]);

    const found = episodes(text, 'acceptance-rerun-after-report');

    assert.equal(found.count, 1);
  });

  it('rejects a rerun after a failing run that printed a FAIL line', () => {
    const text = transcript('hi', [
      step(
        call(
          'Bash',
          { command: `${acceptance} | tail -5` },
          'Exit code 1\nFAIL src/parser.test.ts > parses a header',
        ),
      ),
      step(call('Bash', { command: `${acceptance} | tail -40` })),
    ]);

    assertNone(text, 'acceptance-rerun-after-report');
  });

  const unnamedFailure = 'Exit code 1\nℹ tests 3\nℹ fail 1';
  const boundedReruns = {
    'the tail inside the quotes': [
      `node .claude/scripts/run-bounded.mjs --tag x/1 -- '${acceptance} | tail -5'`,
      `node .claude/scripts/run-bounded.mjs --tag x/1 -- '${acceptance} | tail -40'`,
    ],
    'the tail outside the wrapper': [
      `node .claude/scripts/run-bounded.mjs -- '${acceptance}' | tail -5`,
      `node .claude/scripts/run-bounded.mjs -- '${acceptance}' | tail -40`,
    ],
    'a bare failing run first': [
      `${acceptance} | tail -5`,
      `node .claude/scripts/run-bounded.mjs --tag x/1 --timeout-ms 600000 -- "${acceptance}"`,
    ],
  };
  for (const [label, [failingRun, rerun]] of Object.entries(boundedReruns))
    it(`matches a run-bounded.mjs rerun after a failing run that named no test, with ${label}`, () => {
      const text = transcript('hi', [
        step(call('Bash', { command: failingRun }, unnamedFailure)),
        step(call('Bash', { command: rerun })),
      ]);

      const found = episodes(text, 'acceptance-rerun-after-report');

      assert.equal(found.count, 1);
    });

  it('matches a run-bounded.mjs launch of a command the report quotes bare', () => {
    const text = transcript('hi', [
      step({ ...dispatch, output: report }),
      step(
        call('Bash', {
          command: `node .claude/scripts/run-bounded.mjs --tag x/1 -- '${acceptance}'`,
          run_in_background: true,
        }),
      ),
    ]);

    const found = episodes(text, 'acceptance-rerun-after-report');

    assert.equal(found.count, 1);
  });

  it('matches a run-bounded.mjs launch behind a cd of a command the report quotes bare', () => {
    const text = transcript('hi', [
      step({ ...dispatch, output: report }),
      step(
        call('Bash', {
          command: `cd /r && node .claude/scripts/run-bounded.mjs --tag x/1 -- '${acceptance}'`,
          run_in_background: true,
        }),
      ),
    ]);

    const found = episodes(text, 'acceptance-rerun-after-report');

    assert.equal(found.count, 1);
  });

  it('rejects a run-bounded.mjs rerun of a failing command that is not a check', () => {
    const launch =
      "node .claude/scripts/run-bounded.mjs --tag x/1 -- 'ls -la /missing'";
    const text = transcript('hi', [
      step(call('Bash', { command: launch }, 'Exit code 1')),
      step(call('Bash', { command: launch })),
    ]);

    assertNone(text, 'acceptance-rerun-after-report');
  });

  it('claims a call rerun-unchanged also matches once, so kind shares sum within the total', () => {
    const failing = 'Exit code 1\nℹ tests 3\nℹ fail 1';
    const text = transcript('hi', [
      step(call('Bash', { command: `${acceptance} | tail -5` }, failing)),
      step(call('Bash', { command: `${acceptance} | tail -40` }, failing)),
      step(call('Bash', { command: `${acceptance} | tail -5` })),
    ]);

    const result = summarize([classify(text, '/t/session.jsonl')]);
    const kindCost = result.kinds.reduce(
      (total, entry) => total + entry.costUsd,
      0,
    );

    assert.equal(kindOf(result, 'acceptance-rerun-after-report').calls, 2);
    assert.equal(kindOf(result, 'rerun-unchanged').calls, 0);
    assert.equal(result.totals.costUsd, 9);
    assert.equal(kindCost, 6);
  });
});

describe('grep-after-wireit-skip', () => {
  const build = call('Bash', { command: 'pnpm build' }, '[0] Already fresh');
  const tail = call('Bash', { command: 'tail -50 /tmp/build.log' });

  it('matches a log read within the window after a skip line', () => {
    const text = transcript('hi', [
      step(build),
      step(call('Read', { file_path: '/r/a.ts' })),
      step(tail),
    ]);
    const found = episodes(text, 'grep-after-wireit-skip');
    assert.equal(found.count, 1);
    assert.equal(found.calls, 1);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:6']);
  });

  it('rejects a skip line in the result of a command that is not a check', () => {
    assertNone(
      transcript('hi', [
        step(call('Bash', { command: 'cat notes.txt' }, 'Already fresh')),
        step(tail),
      ]),
      'grep-after-wireit-skip',
    );
  });

  it('matches after a skip from pnpm --filter x check', () => {
    const check = call(
      'Bash',
      { command: 'pnpm --filter @houserules/cli check' },
      'Already fresh',
    );
    assert.equal(
      episodes(
        transcript('hi', [step(check), step(tail)]),
        'grep-after-wireit-skip',
      ).count,
      1,
    );
  });

  it('rejects a read of a .output file or a /tasks/ path', () => {
    for (const command of [
      'tail -20 /tmp/x/tasks/abc.output',
      'cat /r/job.output',
      'grep -n ok /tmp/claude/tasks/abc',
    ])
      assertNone(
        transcript('hi', [step(build), step(call('Bash', { command }))]),
        'grep-after-wireit-skip',
      );
  });

  it('rejects a log read past the window and one after a run that was not skipped', () => {
    assertNone(
      transcript('hi', [step(build), ...reads(3), step(tail)]),
      'grep-after-wireit-skip',
    );
    assertNone(
      transcript('hi', [
        step(call('Bash', { command: 'pnpm build' }, 'built 4 files')),
        step(tail),
      ]),
      'grep-after-wireit-skip',
    );
  });
});

describe('empty-grep-retry', () => {
  it('matches an empty recursive grep followed by a retry that found matches', () => {
    const text = transcript('hi', [
      step(emptyRecursive('grep -rn needle .claude/plans')),
      step(call('Read', { file_path: '/r/a.ts' })),
      step(grepWithMatches('command grep -rn needle .claude/plans/x')),
    ]);

    const found = episodes(text, 'empty-grep-retry');

    assert.equal(found.count, 1);
    assert.equal(found.calls, 1);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:2']);
  });

  it('matches an empty rg followed by a retry rooted deeper', () => {
    const text = transcript('hi', [
      step(emptyRecursive('rg "needle" .claude')),
      step(grepWithMatches('rg needle .claude/plans')),
    ]);

    assert.equal(episodes(text, 'empty-grep-retry').count, 1);
  });

  it('rejects an empty recursive grep with no retry', () => {
    const text = transcript('hi', [
      step(emptyRecursive('grep -R needle .claude/plans')),
      step(call('Bash', { command: 'ls' })),
    ]);

    assertNone(text, 'empty-grep-retry');
  });

  it('rejects a retry with a different pattern', () => {
    const text = transcript('hi', [
      step(emptyRecursive('grep -rn needle .claude/plans')),
      step(grepWithMatches('grep -rn haystack .claude/plans/x')),
    ]);

    assertNone(text, 'empty-grep-retry');
  });

  it('rejects a retry past five Bash calls', () => {
    const filler = Array.from({ length: 5 }, (_, i) =>
      step(call('Bash', { command: `echo ${i}` })),
    );
    const text = transcript('hi', [
      step(emptyRecursive('grep -rn needle .claude/plans')),
      ...filler,
      step(grepWithMatches('command grep -rn needle .claude/plans/x')),
    ]);

    assertNone(text, 'empty-grep-retry');
  });
});

describe('small-agent', () => {
  const subagentPath = '/p/sess/subagents/agent-1.jsonl';

  it('matches a subagent transcript with four calls and prices only the requests with a tool call', () => {
    const text = transcript('go', [...grepCalls(4), textOnly()]);
    const found = episodes(text, 'small-agent', subagentPath);
    assert.equal(found.count, 1);
    assert.equal(found.calls, 4);
    assert.equal(
      found.costUsd,
      12,
      'five requests cost 3 each and the text-only fifth is left out',
    );
    assert.equal(found.wallSeconds, 9);
    assert.deepEqual(found.pointers, [`${subagentPath}:2`]);
  });

  const hoursLater = 36_000;
  const resumes: [string, Json][] = [
    ['a user record', userRecord(hoursLater, 'go on')],
    [
      'a queued_command attachment',
      {
        type: 'attachment',
        timestamp: iso(hoursLater),
        attachment: { type: 'queued_command' },
      },
    ],
  ];
  for (const [name, resume] of resumes)
    it(`leaves the idle time before ${name} out of the wall`, () => {
      const resumed = toText([
        resume,
        assistantRecord(
          hoursLater + 3,
          'msg_resumed',
          [{ type: 'text', text: 'done' }],
          USAGE,
        ),
      ]);
      const text = transcript('go', grepCalls(2)) + resumed;

      const found = episodes(text, 'small-agent', subagentPath);

      assert.equal(found.wallSeconds, 7);
    });

  it('rejects five calls and a main transcript with four', () => {
    assertNone(transcript('go', grepCalls(5)), 'small-agent', subagentPath);
    assertNone(transcript('go', grepCalls(4)), 'small-agent', '/p/sess.jsonl');
  });

  const handback = step(call('SubagentHandback', { message: 'done' }));

  it('leaves a terminal SubagentHandback out of the count and carries the agent type', () => {
    const text = transcript('go', [...reads(3), handback]);

    const found = classify(text, subagentPath, 'backlog-reviewer').kinds[
      'small-agent'
    ].map((episode) => ({
      calls: episode.calls,
      agentType: episode.agentType,
    }));

    assert.deepEqual(found, [{ calls: 3, agentType: 'backlog-reviewer' }]);
  });

  it('leaves a terminal StructuredOutput out of the count', () => {
    const text = transcript('go', [
      ...reads(4),
      step(call('StructuredOutput', { verdict: 'ok' })),
    ]);

    const found = episodes(text, 'small-agent', subagentPath);

    assert.equal(found.calls, 4);
  });

  it('compares the threshold against the count without the terminal handback', () => {
    const text = transcript('go', [...reads(4), handback]);

    const found = episodes(text, 'small-agent', subagentPath);

    assert.equal(found.count, 1);
    assert.equal(found.calls, 4);
  });

  it('rejects five calls before a terminal handback', () => {
    assertNone(
      transcript('go', [...reads(5), handback]),
      'small-agent',
      subagentPath,
    );
  });

  it('groups small-agent episodes by agent type, null apart, ranked by cost', () => {
    const result = summarize([
      classify(
        transcript('go', reads(1)),
        '/p/sess/subagents/agent-a.jsonl',
        'backlog-reviewer',
      ),
      classify(
        transcript('go', reads(2)),
        '/p/sess/subagents/agent-b.jsonl',
        'backlog-reviewer',
      ),
      classify(transcript('go', reads(4)), '/p/sess/subagents/agent-c.jsonl'),
    ]);

    const entry = kindOf(result, 'small-agent');

    assert.deepEqual(entry.agentTypes, [
      { agentType: null, count: 1, calls: 4, wallSeconds: 8, costUsd: 12 },
      {
        agentType: 'backlog-reviewer',
        count: 2,
        calls: 3,
        wallSeconds: 6,
        costUsd: 9,
      },
    ]);
  });

  it('adds agentTypes to the small-agent entry and no other kind', () => {
    const result = summarize([
      classify(transcript('go', reads(1)), '/p/sess/subagents/agent-a.jsonl'),
    ]);

    const withAgentTypes = result.kinds
      .filter((entry) => 'agentTypes' in entry)
      .map((entry) => entry.kind);

    assert.deepEqual(withAgentTypes, ['small-agent']);
  });
});

describe('entrypoints', () => {
  it('sums one row per entrypoint of the main transcripts', () => {
    const text = transcript('go', reads(2));
    const headless = withFirstRecordFields(text, { entrypoint: 'sdk-cli' });
    const interactive = withFirstRecordFields(text, { entrypoint: 'cli' });

    const result = summarize([
      classify(headless, '/t/headless.jsonl'),
      classify(interactive, '/t/interactive.jsonl'),
      classify(interactive, '/p/sess/subagents/agent-1.jsonl'),
    ]);

    const row = { sessions: 1, calls: 2, wallSeconds: 4, costUsd: 6 };
    assert.deepEqual(result.entrypoints, [
      { entrypoint: 'sdk-cli', ...row },
      { entrypoint: 'cli', ...row },
    ]);
  });
});

describe('readAgentType', () => {
  const dir = mkdtempSync(join(tmpdir(), 'waste-audit-meta-'));
  let agentCounter = 0;
  function transcriptBeside(meta: string | undefined): string {
    agentCounter += 1;
    const path = join(dir, `agent-${agentCounter}.jsonl`);
    writeFileSync(path, '');
    if (meta !== undefined)
      writeFileSync(join(dir, `agent-${agentCounter}.meta.json`), meta);
    return path;
  }

  it('returns the agentType of the sibling .meta.json', () => {
    const path = transcriptBeside(
      '{"agentType":"backlog-reviewer","description":"review"}',
    );

    assert.equal(readAgentType(path), 'backlog-reviewer');
  });

  for (const [name, meta] of [
    ['a missing .meta.json', undefined],
    ['an unparsable .meta.json', '{"agentType":'],
    ['a .meta.json with no agentType field', '{"description":"review"}'],
  ])
    it(`returns null for ${name}`, () => {
      const path = transcriptBeside(meta);

      assert.equal(readAgentType(path), null);
    });
});

describe('plan-read-before-write', () => {
  const planWrite = call('Write', { file_path: '/r/.claude/plans/x/PLAN.md' });
  const fire = call('Skill', { skill: 'plan-project' });

  it('matches ten reads between a Skill fire and the first plan write', () => {
    const text = transcript('plan it', [
      step(fire),
      ...reads(10),
      step(planWrite),
    ]);
    const found = episodes(text, 'plan-read-before-write');
    assert.equal(found.count, 1);
    assert.equal(found.calls, 10);
    assert.equal(found.costUsd, 30);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:4']);
  });

  it('matches a typed slash command as the fire', () => {
    const text = transcript('<command-name>/plan-project</command-name>', [
      ...reads(10),
      step(planWrite),
    ]);
    const found = episodes(text, 'plan-read-before-write');
    assert.equal(found.count, 1);
    assert.deepEqual(found.pointers, ['/t/session.jsonl:2']);
  });

  it('rejects nine reads, a write outside the plans dir, and a session that never fired', () => {
    assertNone(
      transcript('plan it', [step(fire), ...reads(9), step(planWrite)]),
      'plan-read-before-write',
    );
    assertNone(
      transcript('plan it', [
        step(fire),
        ...reads(10),
        step(call('Write', { file_path: '/r/src/a.ts' })),
      ]),
      'plan-read-before-write',
    );
    assertNone(
      transcript('plan it', [...reads(10), step(planWrite)]),
      'plan-read-before-write',
    );
  });
});

describe('totals', () => {
  const records = [
    userRecord(0, 'hi'),
    assistantRecord(
      1,
      'msg_a',
      [
        {
          type: 'tool_use',
          id: 'ta1',
          name: 'Read',
          input: { file_path: '/r/x.ts' },
        },
      ],
      USAGE,
    ),
    assistantRecord(
      2,
      'msg_a',
      [
        {
          type: 'tool_use',
          id: 'ta2',
          name: 'Read',
          input: { file_path: '/r/y.ts' },
        },
      ],
      USAGE,
    ),
    userRecord(3, [
      { type: 'tool_result', tool_use_id: 'ta1', content: 'ok' },
      { type: 'tool_result', tool_use_id: 'ta2', content: 'ok' },
    ]),
    assistantRecord(
      4,
      'msg_b',
      [
        {
          type: 'tool_use',
          id: 'tb',
          name: 'Bash',
          input: { command: 'pnpm test' },
        },
      ],
      {
        cache_read_input_tokens: 1_000_000,
        cache_creation_input_tokens: 1_000_000,
        cache_creation: {
          ephemeral_1h_input_tokens: 400_000,
          ephemeral_5m_input_tokens: 600_000,
        },
      },
    ),
    userRecord(5, [{ type: 'tool_result', tool_use_id: 'tb', content: 'ok' }]),
    assistantRecord(
      6,
      'msg_c',
      [
        {
          type: 'tool_use',
          id: 'tc',
          name: 'Bash',
          input: { command: 'pnpm test' },
        },
      ],
      { input_tokens: 500_000 },
    ),
    userRecord(9, [{ type: 'tool_result', tool_use_id: 'tc', content: 'ok' }]),
    assistantRecord(10, 'msg_d', [{ type: 'text', text: 'done' }], USAGE),
  ];
  const text =
    records.map((record) => JSON.stringify(record)).join('\n') + '\n';

  it('sums calls, wall seconds, and cost over every tool call', () => {
    const result = summarize([classify(text, '/t/multi.jsonl')]);
    assert.equal(result.sessions, 1);
    assert.deepEqual(result.totals, { calls: 4, wallSeconds: 9, costUsd: 7.2 });
    assert.deepEqual(result.unpricedModels, []);
  });

  it('attributes the rerun episode its own request only', () => {
    const rerun = episodes(text, 'rerun-unchanged', '/t/multi.jsonl');
    assert.equal(rerun.count, 1);
    assert.equal(rerun.calls, 1);
    assert.equal(rerun.wallSeconds, 4);
    assert.equal(rerun.costUsd, 1);
    assert.equal(rerun.inputTokens, 500_000);
    assert.equal(rerun.outputTokens, 0);
    assert.equal(rerun.sessionsAffected, 1);
    assert.deepEqual(rerun.pointers, ['/t/multi.jsonl:7']);
  });

  it('ranks pointers by episode cost across files and counts affected files', () => {
    const cheap = transcript('hi', [
      step(call('Bash', { command: 'pnpm test' })),
      step(call('Bash', { command: 'pnpm test' })),
    ]);
    const result = summarize([
      classify(cheap, '/t/cheap.jsonl'),
      classify(text, '/t/multi.jsonl'),
    ]);
    const rerun = kindOf(result, 'rerun-unchanged');
    assert.equal(rerun.count, 2);
    assert.equal(rerun.sessionsAffected, 2);
    assert.deepEqual(rerun.pointers, ['/t/cheap.jsonl:4', '/t/multi.jsonl:7']);
  });

  it('starts a request wall at the api-request after the last user record, not at a late-stamped attachment', () => {
    const result = summarize([classify(lateStampedText(), '/t/late.jsonl')]);

    assert.equal(result.totals.wallSeconds, 61);
  });

  it('starts a span at the api-request after an idle stretch, not at the user record', () => {
    const wall = resumedWall({ type: 'api-request', timestamp: iso(3600) });

    assert.equal(wall, 10);
  });

  it('starts a span at the user record when only an attachment follows it', () => {
    const wall = resumedWall({ type: 'attachment', timestamp: iso(3605) });

    assert.equal(wall, 3610);
  });

  it('starts a span at the user record when the api-request has no timestamp', () => {
    const wall = resumedWall({ type: 'api-request' });

    assert.equal(wall, 3610);
  });

  it('starts a span at the user record when the api-request timestamp does not parse', () => {
    const wall = resumedWall({ type: 'api-request', timestamp: 'not-a-time' });

    assert.equal(wall, 3610);
  });

  it('names a model with no price row and prices it at zero', () => {
    const odd = text.replaceAll(MODEL, 'claude-mystery-9');
    const result = summarize([classify(odd, '/t/odd.jsonl')]);
    assert.deepEqual(result.unpricedModels, ['claude-mystery-9']);
    assert.equal(result.totals.costUsd, 0);
  });
});

describe('classify with rules off', () => {
  const subagentPath = '/p/sess/subagents/agent-1.jsonl';
  const edit = call('Edit', { file_path: '/r/a.ts' });
  const handback = step(call('SubagentHandback', { message: 'done' }));
  const acceptance = 'pnpm --filter @houserules/cli test';
  const report = `SLICE 1: DONE\nAcceptance\n$ ${acceptance}\n12 passed`;
  const compound = `cd /r && ${acceptance}`;
  const readA = call('Read', { file_path: '/r/a.ts', offset: 10, limit: 50 });
  const launch = call('Bash', {
    command: keepaliveCommand,
    run_in_background: true,
  });

  interface Fixture {
    name: string;
    rule: string;
    before: number;
    after: number;
    fileName?: string;
    measure: Measure;
    text: () => string;
  }

  const fixtures: Fixture[] = [
    {
      name: 'a summary flagged isCompactSummary',
      rule: 'compaction-ask',
      before: 1,
      after: 0,
      measure: countOf('ask-to-act-gap'),
      text: () =>
        withFirstRecordFields(
          transcript('Summary: the user asked to fix the parser.', [
            ...reads(10),
            step(edit),
          ]),
          { isCompactSummary: true },
        ),
    },
    {
      name: 'a continuation opener',
      rule: 'compaction-ask',
      before: 1,
      after: 0,
      measure: countOf('ask-to-act-gap'),
      text: () =>
        transcript(
          'This session is being continued from a previous conversation that ran out of context. The user asked to fix the parser.',
          [...reads(10), step(edit)],
        ),
    },
    {
      name: 'a gap a compaction boundary interrupts',
      rule: 'compaction-ask',
      before: 1,
      after: 0,
      measure: countOf('ask-to-act-gap'),
      text: () =>
        transcript('fix it', [
          ...reads(5, 'before'),
          boundary(),
          ...reads(5, 'after'),
          step(edit),
        ]),
    },
    {
      name: 'an api-request an hour after the user record',
      rule: 'span-clock',
      before: 3610,
      after: 10,
      measure: totalWall,
      text: () =>
        resumedCallText({ type: 'api-request', timestamp: iso(3600) }),
    },
    {
      name: 'an api-request before a late-stamped attachment',
      rule: 'span-clock',
      measure: totalWall,
      text: lateStampedText,
      before: 62,
      after: 61,
    },
    {
      name: 'three Reads and a terminal SubagentHandback',
      rule: 'terminal-handback',
      before: 4,
      after: 3,
      fileName: subagentPath,
      measure: callsOf('small-agent'),
      text: () => transcript('go', [...reads(3), handback]),
    },
    {
      name: 'four Reads and a terminal SubagentHandback',
      rule: 'terminal-handback',
      before: 0,
      after: 1,
      fileName: subagentPath,
      measure: countOf('small-agent'),
      text: () => transcript('go', [...reads(4), handback]),
    },
    {
      name: 'four Reads and a terminal StructuredOutput',
      rule: 'terminal-handback',
      before: 0,
      after: 1,
      fileName: subagentPath,
      measure: countOf('small-agent'),
      text: () =>
        transcript('go', [
          ...reads(4),
          step(call('StructuredOutput', { verdict: 'ok' })),
        ]),
    },
    {
      name: 'a Read repeated across a compaction boundary',
      rule: 'reread-reset',
      before: 1,
      after: 0,
      measure: countOf('reread-unchanged'),
      text: () => transcript('hi', [step(readA), boundary(), step(readA)]),
    },
    {
      name: 'a background task output file read twice',
      rule: 'reread-reset',
      before: 1,
      after: 0,
      measure: countOf('reread-unchanged'),
      text: () => {
        const readOutput = call('Read', {
          file_path: '/private/tmp/claude-501/proj/tasks/b7f3k2.output',
        });
        return transcript('hi', [step(readOutput), step(readOutput)]);
      },
    },
    {
      name: 'a check the classifier blocked, then run',
      rule: 'rerun-classifier-blocked',
      before: 1,
      after: 0,
      measure: countOf('rerun-unchanged'),
      text: () =>
        transcript('hi', [
          step(
            call(
              'Bash',
              { command: acceptance },
              'The server-side auto mode classifier gave no verdict (error), so auto mode cannot determine the safety of Bash.',
            ),
          ),
          step(call('Bash', { command: acceptance })),
        ]),
    },
    {
      name: 'two identical keepalive launches in the background',
      rule: 'rerun-keepalive',
      before: 1,
      after: 0,
      measure: countOf('rerun-unchanged'),
      text: () => transcript('hi', [step(launch), step(launch)]),
    },
    {
      name: 'a compound command whose text before a grep sits in the report',
      rule: 'acceptance-claims',
      before: 0,
      after: 1,
      measure: countOf('acceptance-rerun-after-report'),
      text: () =>
        transcript('hi', [
          step(
            call(
              'Agent',
              { prompt: 'do it' },
              `SLICE 1: DONE\nAcceptance\n$ ${compound}\n12 passed`,
            ),
          ),
          step(call('Bash', { command: `${compound} | grep -E "pass|fail"` })),
        ]),
    },
    {
      name: 'a command quoted in a meta hand-back',
      rule: 'acceptance-claims',
      before: 0,
      after: 1,
      measure: countOf('acceptance-rerun-after-report'),
      text: () =>
        transcript('hi', [
          metaNote(
            `Another Claude session sent a message.\n<agent-message>[Subagent hand-back]\n${report}\n</agent-message>`,
          ),
          step(call('Bash', { command: acceptance })),
        ]),
    },
    {
      name: 'a rerun after a failing run that named no test',
      rule: 'acceptance-claims',
      before: 0,
      after: 1,
      measure: countOf('acceptance-rerun-after-report'),
      text: () =>
        transcript('hi', [
          step(
            call(
              'Bash',
              { command: `${acceptance} | tail -5` },
              'Exit code 1\nℹ tests 3\nℹ fail 1',
            ),
          ),
          step(call('Bash', { command: `${acceptance} | tail -40` })),
        ]),
    },
  ];

  for (const fixture of fixtures) {
    const fileName = fixture.fileName ?? '/t/session.jsonl';

    it(`reports ${fixture.before} for ${fixture.name} with ${fixture.rule} off`, () => {
      assert.equal(
        fixture.measure(fixture.text(), fileName, [fixture.rule]),
        fixture.before,
      );
    });

    it(`reports ${fixture.after} for ${fixture.name} with every rule on`, () => {
      assert.equal(
        fixture.measure(fixture.text(), fileName, []),
        fixture.after,
      );
    });

    it(`reports ${fixture.before} for ${fixture.name} with all off`, () => {
      assert.equal(
        fixture.measure(fixture.text(), fileName, ['all']),
        fixture.before,
      );
    });
  }

  it('runs every rule when called with no disabled ids', () => {
    const text = transcript('hi', [step(launch), step(launch)]);

    const result = classify(text, '/t/session.jsonl');

    assert.deepEqual(result.kinds['rerun-unchanged'], []);
  });

  it('keeps the boundary reread reset with compaction-ask off', () => {
    const text = transcript('hi', [step(readA), boundary(), step(readA)]);

    assert.equal(
      countOf('reread-unchanged')(text, '/t/session.jsonl', ['compaction-ask']),
      0,
    );
  });

  it('hands a call acceptance-claims claimed to rerun-unchanged once, within the total, with that rule off', () => {
    const failing = 'Exit code 1\nℹ tests 3\nℹ fail 1';
    const text = transcript('hi', [
      step(call('Bash', { command: `${acceptance} | tail -5` }, failing)),
      step(call('Bash', { command: `${acceptance} | tail -40` }, failing)),
      step(call('Bash', { command: `${acceptance} | tail -5` })),
    ]);

    const result = summaryOf(text, '/t/session.jsonl', ['acceptance-claims']);

    assert.deepEqual(
      {
        calls: Object.fromEntries(
          result.kinds.map((entry) => [entry.kind, entry.calls]),
        ),
        kindCost: result.kinds.reduce(
          (total, entry) => total + entry.costUsd,
          0,
        ),
        totalCost: result.totals.costUsd,
      },
      {
        calls: {
          'rerun-unchanged': 1,
          'reread-unchanged': 0,
          'ask-to-act-gap': 0,
          'acceptance-rerun-after-report': 0,
          'grep-after-wireit-skip': 0,
          'small-agent': 0,
          'plan-read-before-write': 0,
          'empty-grep-retry': 0,
        },
        kindCost: 3,
        totalCost: 9,
      },
    );
  });

  it('names seven rules and ablates each, then all', () => {
    assert.deepEqual(ABLATION_IDS, [
      'compaction-ask',
      'span-clock',
      'terminal-handback',
      'reread-reset',
      'rerun-classifier-blocked',
      'rerun-keepalive',
      'acceptance-claims',
      'all',
    ]);
    assert.deepEqual(RULE_IDS, ABLATION_IDS.slice(0, 7));
  });
});

describe('cli', () => {
  it('prints waste-audit@8 with every kind, and exits 2 with no input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waste-audit-'));
    const file = join(dir, 'session.jsonl');
    writeFileSync(
      file,
      transcript('hi', [
        step(call('Bash', { command: 'pnpm test' })),
        step(call('Bash', { command: 'pnpm test' })),
      ]),
    );
    const journal = join(dir, 'journal.jsonl');
    writeFileSync(journal, '{"not":"a transcript"}\n');
    const list = join(dir, 'sessions.txt');
    writeFileSync(
      list,
      `# comment\n${file}\t100\t2026-11-20T00:00:00Z\n${journal}\t1\tx\n`,
    );

    const run = spawnSync(process.execPath, [SCRIPT, '--sessions', list], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 0);
    const parsed = parseAudit(run.stdout);
    assert.equal(parsed.schema, 'waste-audit@8');
    assert.equal(parsed.sessions, 1);
    assert.deepEqual(
      parsed.kinds.map((entry) => entry.kind),
      KIND_NAMES,
    );
    assert.equal(KIND_NAMES.length, 8);
    for (const entry of parsed.kinds) assert.ok(entry.rule.length > 0);
    assert.equal(kindOf(parsed, 'rerun-unchanged').count, 1);

    const none = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
    assert.equal(none.status, 2);
    assert.match(none.stderr, /Usage/);
    const onlyJournal = spawnSync(process.execPath, [SCRIPT, journal], {
      encoding: 'utf8',
    });
    assert.equal(onlyJournal.status, 2);
  });

  it('lists a slow Bash call no kind claims in bashWall', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waste-audit-'));
    const file = join(dir, 'abc-session.jsonl');
    const use = {
      type: 'tool_use',
      id: 'toolu_slow',
      name: 'Bash',
      input: { command: 'cd /r && pnpm --filter @x/y run build' },
    };
    const records = [
      userRecord(0, 'hi'),
      assistantRecord(1, 'msg_slow', [use], USAGE),
      userRecord(121, [
        { type: 'tool_result', tool_use_id: 'toolu_slow', content: 'ok' },
      ]),
    ];
    writeFileSync(
      file,
      records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    );

    const run = spawnSync(process.execPath, [SCRIPT, file], {
      encoding: 'utf8',
    });

    assert.equal(run.status, 0, run.stderr);
    const parsed = parseAudit(run.stdout);
    assert.deepEqual(
      parsed.kinds.map((entry) => entry.count),
      [0, 0, 0, 0, 0, 0, 0, 0],
    );
    assert.deepEqual(parsed.bashWall.families[0], {
      family: 'pnpm build',
      calls: 1,
      subagentCalls: 0,
      unscopedCalls: 0,
      seconds: 120,
      medianSeconds: 120,
      p90Seconds: 120,
      discountedSeconds: 120,
      discountedMedianSeconds: 120,
      discountedP90Seconds: 120,
    });
    assert.deepEqual(parsed.bashWall.slowest[0], {
      family: 'pnpm build',
      command: 'cd /r && pnpm --filter @x/y run build',
      seconds: 120,
      session: 'abc-session',
      startedAt: '2026-11-20T00:00:01.000Z',
      isSubagent: false,
      discountedSeconds: 120,
    });
  });

  const suspensions = [
    {
      name: 'a sleep loop capped at 270 s that spans 2,094 s',
      input: { command: keepaliveLoop, timeout: 3_000_000 },
      toolUseResult: {},
      seconds: 2094,
      discountedSeconds: 270,
    },
    {
      name: 'a command that outlasts its input.timeout',
      input: { command: 'grep -rn x src', timeout: 120_000 },
      toolUseResult: {},
      seconds: 972,
      discountedSeconds: 120,
    },
    {
      name: 'a command that outlasts the timeout only its result records',
      input: { command: 'make' },
      toolUseResult: { timedOutAfterMs: 600_000 },
      seconds: 4978.3,
      discountedSeconds: 600,
    },
    {
      name: 'a command with no recorded timeout and no sleep cap',
      input: { command: 'make' },
      toolUseResult: {},
      seconds: 387,
      discountedSeconds: 387,
    },
    {
      name: 'a sleep loop that ends under its cap',
      input: { command: keepaliveLoop },
      toolUseResult: {},
      seconds: 45,
      discountedSeconds: 45,
    },
  ];
  for (const suspension of suspensions)
    it(`reports raw and discounted bashWall seconds for ${suspension.name}`, () => {
      const file = join(
        mkdtempSync(join(tmpdir(), 'waste-audit-')),
        'session.jsonl',
      );
      const use = {
        type: 'tool_use',
        id: 'toolu_long',
        name: 'Bash',
        input: suspension.input,
      };
      const result = userRecord(1 + suspension.seconds, [
        { type: 'tool_result', tool_use_id: 'toolu_long', content: 'ok' },
      ]);
      writeFileSync(
        file,
        toText([
          userRecord(0, 'hi'),
          assistantRecord(1, 'msg_long', [use], USAGE),
          { ...result, toolUseResult: suspension.toolUseResult },
        ]),
      );

      const run = spawnSync(process.execPath, [SCRIPT, file], {
        encoding: 'utf8',
      });

      assert.equal(run.status, 0, run.stderr);
      const wall = parseAudit(run.stdout).bashWall;
      assert.deepEqual(
        [wall.families[0], wall.slowest[0]].map((row) => [
          row?.seconds,
          row?.discountedSeconds,
        ]),
        [
          [suspension.seconds, suspension.discountedSeconds],
          [suspension.seconds, suspension.discountedSeconds],
        ],
      );
    });

  it('discounts one call of a family and keeps the raw slowest order', () => {
    const file = join(
      mkdtempSync(join(tmpdir(), 'waste-audit-')),
      'session.jsonl',
    );
    const calls = [
      { id: 'toolu_awake', timeout: 600_000, start: 1, end: 301 },
      { id: 'toolu_asleep', timeout: 60_000, start: 400, end: 1400 },
      { id: 'toolu_short', timeout: 60_000, start: 1500, end: 1510 },
    ];
    writeFileSync(
      file,
      toText(
        calls.flatMap(({ id, timeout, start, end }) => [
          assistantRecord(
            start,
            id,
            [
              {
                type: 'tool_use',
                id,
                name: 'Bash',
                input: { command: 'make', timeout },
              },
            ],
            USAGE,
          ),
          userRecord(end, [
            { type: 'tool_result', tool_use_id: id, content: 'ok' },
          ]),
        ]),
      ),
    );

    const run = spawnSync(process.execPath, [SCRIPT, file], {
      encoding: 'utf8',
    });

    const wall = parseAudit(run.stdout).bashWall;
    assert.deepEqual(wall.families[0], {
      family: 'make',
      calls: 3,
      subagentCalls: 0,
      unscopedCalls: 0,
      seconds: 1310,
      medianSeconds: 300,
      p90Seconds: 1000,
      discountedSeconds: 370,
      discountedMedianSeconds: 60,
      discountedP90Seconds: 300,
    });
    assert.deepEqual(
      wall.slowest.map((row) => [
        row.session,
        row.seconds,
        row.discountedSeconds,
      ]),
      [
        ['session', 1000, 60],
        ['session', 300, 300],
        ['session', 10, 10],
      ],
    );
  });

  it('tags a subagent call with its parent session in bashWall', () => {
    const subagents = join(
      mkdtempSync(join(tmpdir(), 'waste-audit-')),
      'parent-1',
      'subagents',
    );
    mkdirSync(subagents, { recursive: true });
    const file = join(subagents, 'agent-a1.jsonl');
    writeFileSync(
      file,
      transcript('go', [step(call('Bash', { command: 'ls' }))]),
    );

    const run = spawnSync(process.execPath, [SCRIPT, file], {
      encoding: 'utf8',
    });

    const wall = parseAudit(run.stdout).bashWall;
    assert.equal(wall.slowest[0]?.session, 'parent-1');
    assert.equal(wall.slowest[0]?.isSubagent, true);
    assert.equal(wall.includesSubagents, true);
  });

  it('prints the agent type read beside a subagent transcript on the small-agent entry', () => {
    const subagents = join(
      mkdtempSync(join(tmpdir(), 'waste-audit-')),
      'subagents',
    );
    mkdirSync(subagents);
    const file = join(subagents, 'agent-a1.jsonl');
    writeFileSync(
      file,
      transcript('go', [
        ...reads(3),
        step(call('SubagentHandback', { message: 'done' })),
      ]),
    );
    writeFileSync(
      join(subagents, 'agent-a1.meta.json'),
      '{"agentType":"backlog-reviewer","description":"review"}',
    );

    const run = spawnSync(process.execPath, [SCRIPT, file], {
      encoding: 'utf8',
    });

    assert.equal(run.status, 0, run.stderr);
    const entry = kindOf(parseAudit(run.stdout), 'small-agent');
    assert.deepEqual(entry.agentTypes, [
      {
        agentType: 'backlog-reviewer',
        count: 1,
        calls: 3,
        wallSeconds: 8,
        costUsd: 12,
      },
    ]);
  });

  describe('--ablate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'waste-audit-ablate-'));
    const file = join(dir, 'session.jsonl');
    const launch = call('Bash', {
      command: keepaliveCommand,
      run_in_background: true,
    });
    writeFileSync(file, transcript('hi', [step(launch), step(launch)]));
    function runAudit(...flags: string[]): WasteAuditDocument {
      const run = spawnSync(process.execPath, [SCRIPT, ...flags, file], {
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.stderr);
      return parseAudit(run.stdout);
    }
    const plain = runAudit();
    const ablated = runAudit('--ablate');

    it('prints no ablation key without the flag', () => {
      assert.deepEqual(Object.keys(plain), [
        'schema',
        'sessions',
        'totals',
        'unpricedModels',
        'entrypoints',
        'bashWall',
        'kinds',
      ]);
    });

    it('keeps every top-level kind figure equal to the run without the flag', () => {
      assert.deepEqual(ablated.kinds, plain.kinds);
    });

    it('prints one entry per rule id with each kind figure recomputed with that rule off', () => {
      const rerunCounts: unknown[][] = [];
      for (const entry of ablated.ablation ?? []) {
        rerunCounts.push([
          entry.rule,
          entry.kinds.find((kind) => kind.kind === 'rerun-unchanged')?.count,
        ]);
      }

      assert.deepEqual(rerunCounts, [
        ['compaction-ask', 0],
        ['span-clock', 0],
        ['terminal-handback', 0],
        ['reread-reset', 0],
        ['rerun-classifier-blocked', 0],
        ['rerun-keepalive', 1],
        ['acceptance-claims', 0],
        ['all', 1],
      ]);
    });

    it('prints each ablated kind without its rule text or agent types', () => {
      const smallAgent = (ablated.ablation ?? [])
        .find((entry) => entry.rule === 'all')
        ?.kinds.find((kind) => kind.kind === 'small-agent');

      assert.deepEqual(Object.keys(smallAgent ?? {}), [
        'kind',
        'count',
        'calls',
        'wallSeconds',
        'inputTokens',
        'outputTokens',
        'costUsd',
        'sessionsAffected',
        'pointers',
      ]);
    });
  });
});
