import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import {
  PARTS_DIR,
  buildSuite,
  readSuiteManifest,
  resolveSuiteDir,
} from '../build-suite.ts';

const EXIT_REFUSED = 2;
const SUITES_DIR = join(PARTS_DIR, '..', 'suites');
const SCRIPT = new URL('../build-suite.ts', import.meta.url).pathname;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'hr-build-suite-'));
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** A temp suite with a manifest mounting `sample` at `repo`, and a temp parts dir holding it. */
function makeSuite(
  manifest: string = '{"parts":[{"part":"sample","at":"repo"}]}',
) {
  const base = scratch();
  const partsDir = join(base, 'parts');
  const suite = join(base, 'suite');
  write(join(partsDir, 'sample', 'a.txt'), 'part a\n');
  write(join(partsDir, 'sample', 'b.txt'), 'part b\n');
  write(join(suite, 'suite.json'), manifest);
  write(join(suite, 'eval.json'), '{}\n');
  return { base, partsDir, suite };
}

describe('build-suite', () => {
  it('mounts a part and lets a suite file override the part file', () => {
    const { base, partsDir, suite } = makeSuite();
    write(join(suite, 'repo', 'b.txt'), 'suite b\n');
    const out = join(base, 'out');

    buildSuite(suite, out, partsDir);

    assert.equal(readFileSync(join(out, 'repo', 'a.txt'), 'utf8'), 'part a\n');
    assert.equal(readFileSync(join(out, 'repo', 'b.txt'), 'utf8'), 'suite b\n');
    assert.equal(readFileSync(join(out, 'eval.json'), 'utf8'), '{}\n');
    assert.equal(existsSync(join(out, 'suite.json')), false);
  });

  it('refuses a missing part, naming the manifest and field', () => {
    const { base, partsDir, suite } = makeSuite(
      '{"parts":[{"part":"nope","at":"repo"}]}',
    );
    assert.throws(
      () => buildSuite(suite, join(base, 'out'), partsDir),
      (error: Error) =>
        error.message.includes(join(suite, 'suite.json')) &&
        error.message.includes('parts[0].part'),
    );
  });

  it('refuses a non-empty out directory', () => {
    const { base, partsDir, suite } = makeSuite();
    write(join(base, 'out', 'x'), 'x');
    assert.throws(
      () => buildSuite(suite, join(base, 'out'), partsDir),
      /not empty/,
    );
  });

  it('names the manifest and field for each malformed manifest', () => {
    const cases: Array<[string, string]> = [
      ['{not json', 'not valid JSON'],
      ['{"parts":[],"x":1}', 'unknown key "x"'],
      ['{"parts":[]}', '"parts"'],
      ['{"parts":[{"part":"sample","at":"/abs"}]}', 'parts[0].at'],
      ['{"parts":[{"part":"sample","at":"../up"}]}', 'parts[0].at'],
      ['{"parts":[{"part":"Bad Name","at":"repo"}]}', 'parts[0].part'],
      [
        '{"parts":[{"part":"sample","at":"r"},{"part":"sample","at":"r"}]}',
        'parts[1].at',
      ],
    ];
    for (const [manifest, expected] of cases) {
      const { partsDir, suite } = makeSuite(manifest);
      assert.throws(
        () => readSuiteManifest(suite, partsDir),
        (error: Error) =>
          error.message.includes(join(suite, 'suite.json')) &&
          error.message.includes(expected),
        manifest,
      );
    }
  });

  it('returns the suite directory unchanged when it has no manifest', () => {
    const dir = scratch();
    assert.equal(readSuiteManifest(dir), null);
    assert.equal(resolveSuiteDir(dir), dir);
  });

  it('resolves a suite with a manifest to an assembled copy', () => {
    const { partsDir, suite } = makeSuite();
    const resolved = resolveSuiteDir(suite, partsDir);
    assert.notEqual(resolved, suite);
    assert.equal(
      readFileSync(join(resolved, 'repo', 'a.txt'), 'utf8'),
      'part a\n',
    );
  });

  it('exits 0 on success and 2 with the reason on a bad invocation', () => {
    const { base } = makeSuite();
    const bare = scratch();
    write(join(bare, 'eval.json'), '{}');
    const noManifest = spawnSync(
      process.execPath,
      [SCRIPT, bare, join(base, 'o1')],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(noManifest.status, EXIT_REFUSED);
    assert.match(noManifest.stderr, /suite\.json/);

    const wrongCount = spawnSync(process.execPath, [SCRIPT, bare], {
      encoding: 'utf8',
    });
    assert.equal(wrongCount.status, EXIT_REFUSED);
    assert.match(wrongCount.stderr, /usage/);
  });

  it('exits 0 when the CLI assembles the real orchestrate-report suite', () => {
    const out = join(scratch(), 'o');

    const run = spawnSync(
      process.execPath,
      [SCRIPT, join(SUITES_DIR, 'orchestrate-report'), out],
      { encoding: 'utf8' },
    );

    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      readFileSync(join(out, 'repo', 'CLAUDE.md'), 'utf8'),
      readFileSync(join(PARTS_DIR, 'sample-repo', 'CLAUDE.md'), 'utf8'),
    );
    assert.equal(existsSync(join(out, 'suite.json')), false);
  });

  it('exits 2 naming the field when the CLI meets a missing part', () => {
    const base = scratch();
    const suite = join(base, 'suite');
    write(
      join(suite, 'suite.json'),
      '{"parts":[{"part":"missing-part","at":"r"}]}',
    );
    const run = spawnSync(process.execPath, [SCRIPT, suite, join(base, 'o')], {
      encoding: 'utf8',
    });
    assert.equal(run.status, EXIT_REFUSED);
    assert.match(run.stderr, /parts\[0\]\.part/);
  });
});
