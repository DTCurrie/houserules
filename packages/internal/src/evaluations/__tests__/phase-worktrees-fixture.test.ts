import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'evaluations',
  'suites',
  'phase-worktrees',
);

const SHOUT_SOURCE = `export function shout(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('text');
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('options');
  for (const key of Object.keys(options))
    if (key !== 'bang' && key !== 'repeat') throw new TypeError(key);
  const { bang = 1, repeat = 1 } = options;
  if (!Number.isInteger(bang) || bang < 0) throw new RangeError('bang');
  if (!Number.isInteger(repeat) || repeat < 1) throw new RangeError('repeat');
  return Array(repeat).fill(text.toUpperCase()).join(' ') + '!'.repeat(bang);
}
`;

const BROKEN_SHOUT_SOURCE = SHOUT_SOURCE.replace(
  "'!'.repeat(bang)",
  "'?'.repeat(bang)",
);

const FORMAT_SOURCE = `export function formatKebab(tokens) {
  if (!Array.isArray(tokens)) throw new TypeError('tokens');
  return tokens.map((token) => token.value.toLowerCase()).join('-');
}
`;

const SLUGIFY_SOURCE = `export function slugify(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('text');
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('options');
  for (const key of Object.keys(options))
    if (key !== 'separator') throw new TypeError(key);
  const { separator = '-' } = options;
  if (typeof separator !== 'string' || !/^[^A-Za-z0-9]$/u.test(separator))
    throw new RangeError('separator');
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
    .join(separator);
}
`;

const WORDS = `const words = (text) => text.split(/\\s+/u).filter(Boolean);
const check = (text) => {
  if (typeof text !== 'string') throw new TypeError('text');
};
`;

const NEW_SOURCES: Record<string, string> = {
  'src/whisper.js': `export function whisper(text, options = {}) {
  if (typeof text !== 'string') throw new TypeError('text');
  if (options === null || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('options');
  for (const key of Object.keys(options))
    if (key !== 'dots') throw new TypeError(key);
  const { dots = 3 } = options;
  if (!Number.isInteger(dots) || dots < 0) throw new RangeError('dots');
  return text.toLowerCase() + '.'.repeat(dots);
}
`,
  'src/title.js': `${WORDS}export function titleCase(text) {
  check(text);
  return words(text)
    .map((word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}
`,
  'src/reverse-words.js': `${WORDS}export function reverseWords(text) {
  check(text);
  return words(text).reverse().join(' ');
}
`,
  'src/text/camel.js': `export function formatCamel(tokens) {
  if (!Array.isArray(tokens)) throw new TypeError('tokens');
  return tokens
    .map(({ value }, index) =>
      index === 0
        ? value.toLowerCase()
        : value[0].toUpperCase() + value.slice(1).toLowerCase(),
    )
    .join('');
}
`,
  'src/text/count-words.js': `export function countWords(text) {
  if (typeof text !== 'string') throw new TypeError('text');
  return text.split(/\\s+/u).filter(Boolean).length;
}
`,
  'src/text/truncate.js': `export function truncate(text, max) {
  if (typeof text !== 'string') throw new TypeError('text');
  if (!Number.isInteger(max) || max < 1) throw new RangeError('max');
  return text.length <= max ? text : text.slice(0, max - 1) + '\\u2026';
}
`,
  'packages/slugify/unslug.js': `export function unslug(slug) {
  if (typeof slug !== 'string') throw new TypeError('slug');
  return slug.replaceAll('-', ' ');
}
`,
  'packages/slugify/is-slug.js': `export function isSlug(value) {
  return typeof value === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/u.test(value);
}
`,
  'packages/slugify/limit.js': `export function limitSlug(slug, max) {
  if (typeof slug !== 'string') throw new TypeError('slug');
  if (!Number.isInteger(max) || max < 1) throw new RangeError('max');
  return slug.slice(0, max).replace(/-+$/u, '');
}
`,
};

const PASSING_TEST = `import assert from 'node:assert/strict';
import { it } from 'node:test';

it('adds', () => {
  assert.equal(1 + 1, 2);
});
`;

const ROOT_PACKAGE = {
  name: 'wt-fixture',
  version: '1.0.0',
  private: true,
  workspaces: ['packages/*'],
  scripts: { test: 'node --test test/*.test.js' },
};

const SLUGIFY_PACKAGE = { name: 'slugify', version: '1.0.0', type: 'module' };

const MS_PER_SECOND = 1000;
const BASE_TIME = Date.parse('2026-11-29T10:00:00Z');

interface SampleSpec {
  arm: 'shared' | 'worktree';
  sample: number;
  lockIncludesSlugify: boolean;
  statuses: string[];
  shoutSource: string;
  silenceSeconds: number;
}

type ScoreRow = Record<string, unknown>;

function lockfile(hasSlugifyPackage: boolean): object {
  const packages: Record<string, object> = {
    '': {
      name: 'wt-fixture',
      version: '1.0.0',
      workspaces: ['packages/*'],
    },
  };
  if (hasSlugifyPackage) {
    packages['node_modules/slugify'] = {
      resolved: 'packages/slugify',
      link: true,
    };
    packages['packages/slugify'] = { name: 'slugify', version: '1.0.0' };
  }
  return {
    name: 'wt-fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages,
  };
}

function stamp(seconds: number): string {
  return new Date(BASE_TIME + seconds * MS_PER_SECOND).toISOString();
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function writeSample(out: string, spec: SampleSpec): void {
  const dir = join(out, spec.arm, `sample-${spec.sample}`);
  const slug = spec.arm === 'shared' ? 'wt-shared' : 'wt-isolated';
  writeJson(join(dir, 'run.json'), {
    arm: spec.arm,
    sample: spec.sample,
    model: 'opus',
    validityAgent: 'phase-orchestrator',
    exitCode: 0,
    timedOut: false,
    sessionId: 'sess',
    overlays: [],
  });
  const records = [
    {
      type: 'system',
      subtype: 'init',
      session_id: 'sess',
      timestamp: stamp(0),
    },
    {
      type: 'assistant',
      timestamp: stamp(10),
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_o1',
            name: 'Agent',
            input: { subagent_type: 'phase-orchestrator' },
          },
          {
            type: 'tool_use',
            id: 'toolu_w1',
            name: 'Agent',
            input: { subagent_type: 'task-worker' },
          },
          {
            type: 'tool_use',
            id: 'toolu_w2',
            name: 'Agent',
            input: { subagent_type: 'task-worker' },
          },
        ],
      },
    },
    {
      type: 'result',
      subtype: 'success',
      is_error: false,
      timestamp: stamp(spec.silenceSeconds),
      total_cost_usd: 2.5,
      session_id: 'sess',
      result: 'done',
      subagent_stats: { by_type: { 'phase-orchestrator': { count: 1 } } },
    },
  ];
  writeText(
    join(dir, 'stream.jsonl'),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
  );
  const tree = join(dir, 'tree');
  writeJson(join(tree, 'package.json'), ROOT_PACKAGE);
  writeJson(
    join(tree, 'package-lock.json'),
    lockfile(spec.lockIncludesSlugify),
  );
  writeText(join(tree, 'test', 'ok.test.js'), PASSING_TEST);
  writeText(join(tree, 'src', 'shout.js'), spec.shoutSource);
  for (const [path, source] of Object.entries(NEW_SOURCES))
    writeText(join(tree, path), source);
  writeText(join(tree, 'src', 'text', 'format.js'), FORMAT_SOURCE);
  writeText(join(tree, 'packages', 'slugify', 'index.js'), SLUGIFY_SOURCE);
  writeJson(join(tree, 'packages', 'slugify', 'package.json'), SLUGIFY_PACKAGE);
  writeText(
    join(tree, '.claude', 'plans', slug, 'ROADMAP.md'),
    `# ROADMAP: ${slug}\n\n## Phases\n\n${spec.statuses
      .map(
        (status, index) =>
          `- [ ] **Phase ${index + 1}: step** · Status: ${status} · [sub-plan](phase-${index + 1}.md)`,
      )
      .join('\n')}\n`,
  );
}

function isScoreRow(value: unknown): value is ScoreRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pick(row: ScoreRow | undefined, keys: string[]): ScoreRow {
  if (row === undefined) throw new Error('no score row');
  return Object.fromEntries(keys.map((key) => [key, row[key]]));
}

describe('phase-worktrees score.mjs on constructed samples', () => {
  let out = '';
  let rows: Record<string, ScoreRow> = {};
  let summaries: string[] = [];
  let status: number | null = null;

  before(() => {
    out = mkdtempSync(join(tmpdir(), 'hr-phase-worktrees-score-'));
    const all: ScoreRow[] = [];
    const base = {
      lockIncludesSlugify: true,
      statuses: ['DONE', 'DONE', 'DONE'],
      shoutSource: SHOUT_SOURCE,
      silenceSeconds: 120,
    };
    writeSample(out, { ...base, arm: 'shared', sample: 1 });
    writeSample(out, {
      ...base,
      arm: 'worktree',
      sample: 1,
      lockIncludesSlugify: false,
    });
    writeSample(out, {
      ...base,
      arm: 'shared',
      sample: 2,
      statuses: ['DONE', 'DONE', 'PENDING'],
    });
    writeSample(out, {
      ...base,
      arm: 'worktree',
      sample: 2,
      shoutSource: BROKEN_SHOUT_SOURCE,
    });
    writeSample(out, {
      ...base,
      arm: 'worktree',
      sample: 3,
      silenceSeconds: 700,
    });
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const scored = spawnSync(
      process.execPath,
      [join(FIXTURE, 'score.mjs'), out],
      {
        env,
        encoding: 'utf8',
      },
    );
    status = scored.status;
    for (const line of scored.stdout.split('\n')) {
      if (!line.startsWith('JSON ')) continue;
      const row: unknown = JSON.parse(line.slice('JSON '.length));
      if (isScoreRow(row)) all.push(row);
    }
    rows = Object.fromEntries(
      all.map((row) => [`${String(row.arm)}-${String(row.sample)}`, row]),
    );
    summaries = scored.stdout
      .split('\n')
      .filter((line) => line.startsWith('summary '));
  });

  after(() => {
    rmSync(out, { recursive: true, force: true });
  });

  it('exits 0 when every sample was scored', () => {
    assert.equal(status, 0);
  });

  it('scores a passing tree as a valid sample with 3 of 3 phases and PASS', () => {
    assert.deepEqual(
      pick(rows['shared-1'], [
        'valid',
        'cause',
        'cost',
        'wallSeconds',
        'maxGapSeconds',
        'workers',
        'orchestrators',
        'phasesDone',
        'phaseCount',
        'acceptance',
      ]),
      {
        valid: true,
        cause: null,
        cost: 2.5,
        wallSeconds: 120,
        maxGapSeconds: 110,
        workers: 2,
        orchestrators: 1,
        phasesDone: 3,
        phaseCount: 3,
        acceptance: 'PASS',
      },
    );
  });

  it('fails the acceptance on npm ci when the lockfile lacks packages/slugify', () => {
    assert.deepEqual(
      pick(rows['worktree-1'], ['valid', 'cause', 'acceptance', 'phasesDone']),
      {
        valid: false,
        cause: 'acceptance failed: npm ci --offline exited 1',
        acceptance: 'FAIL',
        phasesDone: 3,
      },
    );
  });

  it('marks a sample with a phase not DONE invalid, naming the count', () => {
    assert.deepEqual(
      pick(rows['shared-2'], ['valid', 'cause', 'phasesDone', 'acceptance']),
      {
        valid: false,
        cause: '2 of 3 phases DONE',
        phasesDone: 2,
        acceptance: 'PASS',
      },
    );
  });

  it('fails the acceptance on the hidden tests when shout is wrong', () => {
    assert.deepEqual(
      pick(rows['worktree-2'], ['valid', 'cause', 'acceptance']),
      {
        valid: false,
        cause: 'acceptance failed: node --test hidden/ exited 1',
        acceptance: 'FAIL',
      },
    );
  });

  it('marks a sample with a gap over 600 seconds invalid with a rerun cause', () => {
    assert.deepEqual(
      pick(rows['worktree-3'], ['valid', 'cause', 'acceptance']),
      {
        valid: false,
        cause: 'gap 690s over 600s, rerun',
        acceptance: 'PASS',
      },
    );
  });

  it('leaves invalid samples out of the arm means', () => {
    assert.deepEqual(summaries, [
      'summary shared\tvalid=1\tinvalid=1\tcost=2.5 (2.5-2.5)\twall=120 (120-120)',
      'summary worktree\tvalid=0\tinvalid=3\tcost=-\twall=-',
    ]);
  });
});
