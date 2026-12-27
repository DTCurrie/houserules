import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(
  new URL('../study/usage-study.ts', import.meta.url),
);
const USAGE_ERROR = 2;

const usageDocument = {
  projects: [
    {
      name: 'acorn',
      sessions: [
        { id: 's1', turns: 4, weightedIn: 800, cacheRead: 200, models: [] },
      ],
      sessionsStated: 1,
      totals: { turns: 4, weightedIn: 800, cacheRead: 200 },
      hookHealth: [],
      guardReasons: [],
      crashSignatures: [],
      installHealth: {
        cliSource: 'npm',
        cliVersion: '9.9.0',
        exit: 0,
        lines: [],
      },
      bashCalls: 0,
    },
    {
      name: 'bare',
      sessions: [],
      sessionsStated: 0,
      totals: null,
      hookHealth: [],
      guardReasons: [],
      crashSignatures: [],
      installHealth: null,
      bashCalls: null,
    },
  ],
  summary: [
    {
      project: 'acorn',
      kitVersion: '9.9.0',
      installedAt: '2000-01-01',
      sessions: 1,
      turns: 4,
    },
  ],
};

const usageExport = {
  meta: { label: 'acorn', cliVersion: '9.9.0' },
  hooks: { stopHooks: [] },
  bashWall: { calls: 0, timed: 0, background: 0, families: [] },
  friction: { denials: [], interrupts: 0 },
  kitVersions: { rows: [] },
};

const waitTimeline = {
  waits: [
    {
      session: 's1',
      waiter: 'main',
      awaited: 'user',
      charge: 'idle',
      seconds: 30,
      otherWork: 'no',
      endedBy: 'user',
      start: '2000-01-02T00:00:00Z',
    },
  ],
};

const wasteAudit = {
  sessions: 73,
  totals: { calls: 5, wallSeconds: 100, costUsd: 1.5 },
  bashWall: { calls: 0, timed: 0, families: [] },
  kinds: [
    {
      kind: 'invented-kind',
      count: 1,
      calls: 2,
      wallSeconds: 3,
      costUsd: 0.5,
      sessionsAffected: 1,
    },
  ],
};

let workspace: string;

function runStudy(subcommand: string, extraFlags: string[] = []) {
  return spawnSync(
    process.execPath,
    [
      SCRIPT,
      subcommand,
      ...['--workspace', workspace],
      ...['--local-now', 'now.md', '--local-prev', 'prev.md'],
      ...['--wait-timeline', 'waits-other.json'],
      ...['--waste-audit', 'waste-other.json'],
      ...['--current-cli', '9.9.0'],
      ...extraFlags,
    ],
    { encoding: 'utf8' },
  );
}

describe('usage-study with no work documents', () => {
  before(() => {
    workspace = mkdtempSync(join(tmpdir(), 'usage-study-'));
    const exportsDir = join(workspace, 'baseline', 'exports');
    mkdirSync(exportsDir, { recursive: true });
    mkdirSync(join(workspace, 'imports'));
    const exportText = JSON.stringify(usageExport);
    const importText = `\n## Exports\n\n\`\`\`json\n${exportText}\n\`\`\`\n`;
    writeFileSync(join(workspace, 'imports', 'now.md'), importText);
    writeFileSync(join(workspace, 'imports', 'prev.md'), importText);
    writeFileSync(join(exportsDir, 'local--acorn.json'), exportText);
    for (const [file, content] of Object.entries({
      'usage-local.json': usageDocument,
      'usage-local-prev.json': usageDocument,
      'waits-other.json': waitTimeline,
      'waste-other.json': wasteAudit,
    }))
      writeFileSync(join(workspace, 'baseline', file), JSON.stringify(content));
  });

  after(() => rmSync(workspace, { recursive: true, force: true }));

  for (const [subcommand, figures] of [
    ['wall', ['1 waits, 1 sessions', 'waste-other.json: 73 sessions']],
    ['cost', ['| local | acorn |']],
    ['friction', ['| invented-kind | 1 | 2 |']],
  ] as const) {
    it(`prints ${subcommand} for the local machine alone`, () => {
      const run = runStudy(subcommand);

      assert.equal(run.status, 0, run.stderr);
      for (const figure of figures)
        assert.ok(run.stdout.includes(figure), run.stdout);
      assert.doesNotMatch(run.stdout, /\| work\b|NaN|undefined|null/);
    });
  }

  it('exits with the usage error when only one work document is named', () => {
    const run = runStudy('cost', ['--work-now', 'now.md']);

    assert.equal(run.status, USAGE_ERROR);
    assert.match(run.stderr, /^usage:/);
  });
});
