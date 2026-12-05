import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  BUILD_STEPS,
  defaultCacheDir,
  ensureBuild,
  ensureNewestBuild,
  findBuild,
  findNewestBuild,
  type BuildStep,
} from '../build.ts';

const tmp = mkdtempSync(join(tmpdir(), 'bench-build-test-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function fixture(name: string): {
  repoDir: string;
  cacheDir: string;
  counter: string;
  steps: BuildStep[];
} {
  const dir = join(tmp, name);
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, 'init', '-q');
  git(repoDir, 'config', 'user.name', 'Test');
  git(repoDir, 'config', 'user.email', 'test@example.com');
  git(repoDir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(repoDir, 'a.txt'), 'a\n');
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-q', '-m', 'one');
  const counter = join(dir, 'counter.txt');
  const script = `const fs=require('fs');fs.writeFileSync('built.txt','ok');fs.appendFileSync(${JSON.stringify(counter)},'x\\n')`;
  return {
    repoDir,
    cacheDir: join(dir, 'cache'),
    counter,
    steps: [[process.execPath, ['-e', script]]],
  };
}

function worktrees(repoDir: string): string[] {
  return git(repoDir, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree '));
}

describe('ensureBuild', () => {
  it('builds once, then reuses the cached build', () => {
    const { repoDir, cacheDir, counter, steps } = fixture('reuse');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();
    const first = ensureBuild('HEAD', { repoDir, cacheDir, steps });
    assert.equal(first.cached, false);
    assert.equal(first.commit, sha);
    assert.equal(first.root, join(cacheDir, sha));
    assert.equal(readFileSync(join(first.root, 'built.txt'), 'utf8'), 'ok');
    assert.equal(worktrees(repoDir).length, 1);
    const count = readFileSync(counter, 'utf8');

    const second = ensureBuild('HEAD', { repoDir, cacheDir, steps });
    assert.equal(second.cached, true);
    assert.equal(second.root, first.root);
    assert.equal(readFileSync(counter, 'utf8'), count);
  });

  it('throws on a failing step and leaves nothing behind', () => {
    const { repoDir, cacheDir } = fixture('fail');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();
    const steps: BuildStep[] = [[process.execPath, ['-e', 'process.exit(3)']]];
    assert.throws(
      () => ensureBuild('HEAD', { repoDir, cacheDir, steps }),
      /exit 3/,
    );
    assert.equal(worktrees(repoDir).length, 1);
    assert.equal(existsSync(join(cacheDir, sha)), false);
  });

  it('rebuilds a cache directory that lacks the completion marker', () => {
    const { repoDir, cacheDir, counter, steps } = fixture('partial');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(cacheDir, sha), { recursive: true });
    writeFileSync(join(cacheDir, sha, 'stale.txt'), 'x');
    const result = ensureBuild('HEAD', { repoDir, cacheDir, steps });
    assert.equal(result.cached, false);
    assert.equal(readFileSync(counter, 'utf8'), 'x\n');
    assert.equal(existsSync(join(result.root, 'stale.txt')), false);
    assert.equal(existsSync(join(result.root, 'built.txt')), true);
  });

  it('takes over a lock left by a process that has exited, then releases it', () => {
    const { repoDir, cacheDir, steps } = fixture('abandoned-lock');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();
    const exitedPid = spawnSync(process.execPath, ['-e', '0']).pid;
    mkdirSync(join(cacheDir, `${sha}.lock`), { recursive: true });
    writeFileSync(join(cacheDir, `${sha}.lock`, 'pid'), String(exitedPid));

    const result = ensureBuild('HEAD', { repoDir, cacheDir, steps });

    assert.equal(result.cached, false);
    assert.equal(existsSync(join(cacheDir, `${sha}.lock`)), false);
  });
});

describe('constants', () => {
  it('defaults', () => {
    assert.equal(
      defaultCacheDir('/repo'),
      join('/repo', 'node_modules', '.cache', 'houserules-bench', 'builds'),
    );
    assert.deepEqual(
      BUILD_STEPS.map(([c, a]) => [c, ...a].join(' ')),
      ['pnpm install --frozen-lockfile', 'pnpm build', 'pnpm dogfood'],
    );
  });
});

function writeMarker(cacheDir: string, name: string, marker: unknown): void {
  mkdirSync(join(cacheDir, name), { recursive: true });
  writeFileSync(
    join(cacheDir, name, '.bench-build.json'),
    JSON.stringify(marker),
  );
}

describe('findNewestBuild', () => {
  it('returns the build whose marker finished last, ignoring a directory with no marker', () => {
    const cacheDir = join(tmp, 'newest', 'cache');
    writeMarker(cacheDir, 'aaa', {
      commit: 'aaa',
      finishedAt: '2026-11-02T00:00:00.000Z',
    });
    writeMarker(cacheDir, 'bbb', {
      commit: 'bbb',
      finishedAt: '2026-11-01T00:00:00.000Z',
    });
    mkdirSync(join(cacheDir, 'ccc'), { recursive: true });

    assert.deepEqual(findNewestBuild({ cacheDir }), {
      commit: 'aaa',
      root: join(cacheDir, 'aaa'),
    });
  });

  it('returns null when the cache directory does not exist', () => {
    assert.equal(
      findNewestBuild({ cacheDir: join(tmp, 'newest-missing') }),
      null,
    );
  });
});

describe('ensureNewestBuild', () => {
  it('builds rev when no build has finished', () => {
    const { repoDir, cacheDir, counter, steps } = fixture('newest-build');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();

    const result = ensureNewestBuild('HEAD', { repoDir, cacheDir, steps });

    assert.deepEqual(result, { commit: sha, root: join(cacheDir, sha) });
    assert.equal(readFileSync(counter, 'utf8'), 'x\n');
  });

  it('returns a finished build of another commit without building rev', () => {
    const { repoDir, cacheDir, counter, steps } = fixture('newest-reuse');
    writeMarker(cacheDir, 'older', {
      commit: 'older',
      finishedAt: '2026-11-01T00:00:00.000Z',
    });

    const result = ensureNewestBuild('HEAD', { repoDir, cacheDir, steps });

    assert.deepEqual(result, {
      commit: 'older',
      root: join(cacheDir, 'older'),
    });
    assert.equal(existsSync(counter), false, 'no build step ran');
  });
});

describe('findBuild', () => {
  const MARKER_FILE = '.bench-build.json';

  function assertUntouched(repoDir: string, cacheDir: string): void {
    assert.equal(worktrees(repoDir).length, 1);
    assert.equal(existsSync(cacheDir) ? readdirSync(cacheDir).length : 0, 0);
  }

  it('returns null on an empty cache and adds nothing', () => {
    const { repoDir, cacheDir } = fixture('find-empty');
    assert.equal(findBuild('HEAD', { repoDir, cacheDir }), null);
    assertUntouched(repoDir, cacheDir);
  });

  it('returns null on a cache directory with no marker', () => {
    const { repoDir, cacheDir } = fixture('find-nomarker');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(cacheDir, sha), { recursive: true });
    assert.equal(findBuild('HEAD', { repoDir, cacheDir }), null);
    assert.equal(worktrees(repoDir).length, 1);
    assert.deepEqual(readdirSync(cacheDir), [sha]);
    assert.deepEqual(readdirSync(join(cacheDir, sha)), []);
  });

  it('returns the root once the marker exists', () => {
    const { repoDir, cacheDir } = fixture('find-marker');
    const sha = git(repoDir, 'rev-parse', 'HEAD').trim();
    mkdirSync(join(cacheDir, sha), { recursive: true });
    writeFileSync(join(cacheDir, sha, MARKER_FILE), '{}');
    assert.deepEqual(findBuild('HEAD', { repoDir, cacheDir }), {
      commit: sha,
      root: join(cacheDir, sha),
    });
    assert.equal(worktrees(repoDir).length, 1);
    assert.deepEqual(readdirSync(cacheDir), [sha]);
  });

  it('throws when rev names no commit', () => {
    const { repoDir, cacheDir } = fixture('find-badrev');
    assert.throws(() => findBuild('no-such-rev', { repoDir, cacheDir }));
  });
});
