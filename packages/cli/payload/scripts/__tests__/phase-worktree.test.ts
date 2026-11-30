import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'phase-worktree.mts',
);
const EXECUTABLE_BITS = 0o111;

function phaseWorktree(args: string[], cwd: string) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-c',
      'user.email=t@example.com',
      '-c',
      'user.name=t',
      '-c',
      'core.quotePath=false',
      ...args,
    ],
    { cwd, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout;
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** `git mv` inside a worktree, creating the destination's directory first. */
function moveFile(root: string, from: string, to: string): void {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  git(root, 'mv', from, to);
}

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

/** A committed repo whose `.gitignore` covers `.claude/worktrees/`, as an installed repo's does. */
function mainRepo(files: Record<string, string> = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'phase-worktree-')));
  git(dir, 'init', '-q');
  const tracked = {
    '.gitignore': '.claude/worktrees/\n.env\n',
    'a.txt': 'a\n',
    ...files,
  };
  for (const [file, text] of Object.entries(tracked))
    write(join(dir, file), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/** Runs `create` and returns the worktree root it printed. */
function createWorktree(main: string, plan = 'demo', phase = '1'): string {
  const result = phaseWorktree(['create', plan, phase], main);
  if (result.status !== 0) throw new Error(result.stderr);
  const rootLine = result.stdout
    .split('\n')
    .find((entry) => entry.startsWith('root: '));
  return (rootLine ?? '').slice('root: '.length);
}

/** Runs `patch` and returns the patch file it printed. */
function patchOf(root: string): string {
  const result = phaseWorktree(['patch', root], root);
  if (result.status !== 0) throw new Error(result.stderr);
  return (result.stdout.split('\n')[0] ?? '').slice('patch: '.length);
}

function mainState(main: string) {
  return {
    status: git(main, 'status', '--porcelain', '--untracked-files=all'),
    index: readFileSync(join(main, '.git', 'index')),
    stash: git(main, 'stash', 'list'),
  };
}

function worktreeCount(main: string): number {
  return git(main, 'worktree', 'list').trim().split('\n').length;
}

describe('phase-worktree create', () => {
  it('seeds the worktree with a tracked edit and an untracked file from the main checkout', () => {
    const main = mainRepo();
    write(join(main, 'a.txt'), 'a edited\n');
    write(join(main, 'notes/new.txt'), 'untracked\n');

    const root = createWorktree(main);

    expect(read(join(root, 'a.txt'))).toBe('a edited\n');
    expect(read(join(root, 'notes/new.txt'))).toBe('untracked\n');
  });

  it('leaves the main checkout status, index, and stash list byte-identical', () => {
    const main = mainRepo();
    write(join(main, 'a.txt'), 'a edited\n');
    write(join(main, 'notes/new.txt'), 'untracked\n');
    const before = mainState(main);

    createWorktree(main);

    expect(mainState(main)).toEqual(before);
  });

  it('prints the root, the base tree id, and the install command, and nothing else', () => {
    const main = mainRepo({ 'pnpm-lock.yaml': 'lockfileVersion: 9\n' });

    const result = phaseWorktree(['create', 'demo', '1'], main);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(
      new RegExp(
        `^root: ${main}/\\.claude/worktrees/demo-1\\nbase: [0-9a-f]{40}\\ninstall: pnpm install --offline --frozen-lockfile\\n$`,
      ),
    );
  });

  it('records the printed base in houserules-base inside the worktree git directory', () => {
    const main = mainRepo();

    const result = phaseWorktree(['create', 'demo', '1'], main);

    const root = `${main}/.claude/worktrees/demo-1`;
    const gitDir = git(root, 'rev-parse', '--absolute-git-dir').trim();
    const base = /base: ([0-9a-f]{40})/.exec(result.stdout)?.[1];
    expect(read(join(gitDir, 'houserules-base'))).toBe(`${base}\n`);
  });

  it('prints install: none when the main checkout has no lockfile', () => {
    const main = mainRepo();

    const result = phaseWorktree(['create', 'demo', '1'], main);

    expect(result.stdout).toContain('install: none\n');
  });

  it('writes a slash in a milestone member slug as a dash in the directory name', () => {
    const main = mainRepo();

    const root = createWorktree(main, 'milestone/member', '2');

    expect(root).toBe(`${main}/.claude/worktrees/milestone-member-2`);
  });

  it('does not copy a file the main checkout ignores', () => {
    const main = mainRepo();
    write(join(main, '.env'), 'SECRET=1\n');

    const root = createWorktree(main);

    expect(
      existsSync(join(root, '.env')),
      '.env is ignored, so it must stay out',
    ).toBe(false);
  });

  it('keeps a path with a space and a non-ASCII name through create and patch', () => {
    const main = mainRepo({ 'dir with space/file.txt': 'one\n' });
    write(join(main, 'dir with space/file.txt'), 'two\n');
    write(join(main, 'naïve-café.txt'), 'untracked\n');
    const root = createWorktree(main);
    write(join(root, 'dir with space/file.txt'), 'three\n');
    write(join(root, 'naïve-café.txt'), 'edited\n');

    const result = phaseWorktree(['patch', root], root);

    expect(read(join(root, 'dir with space/file.txt'))).toBe('three\n');
    expect(result.stdout.split('\n').slice(1)).toEqual([
      'paths: 2',
      'dir with space/file.txt',
      'naïve-café.txt',
      '',
    ]);
  });

  it('resolves the main checkout when run from inside another worktree', () => {
    const main = mainRepo();
    const first = createWorktree(main, 'demo', '1');

    const second = createWorktree(first, 'demo', '2');

    expect(second).toBe(`${main}/.claude/worktrees/demo-2`);
  });

  it('refuses when the worktree directory already exists', () => {
    const main = mainRepo();
    createWorktree(main);

    const result = phaseWorktree(['create', 'demo', '1'], main);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('already exists');
  });

  it('rejects a phase that is not a slug as a usage error', () => {
    const main = mainRepo();

    const result = phaseWorktree(['create', 'demo', '../escape'], main);

    expect(result.status).toBe(2);
  });
});

describe('phase-worktree create under a sandbox', () => {
  it('exits non-zero and names sandbox.filesystem.allowWrite when git is denied the write', () => {
    const main = mainRepo();
    const realGit = spawnSync('which', ['git'], {
      encoding: 'utf8',
    }).stdout.trim();
    const bin = mkdtempSync(join(tmpdir(), 'fake-git-'));
    write(
      join(bin, 'git'),
      `#!/bin/sh
case "$*" in
  *"worktree add"*)
    echo "fatal: could not create directory of '.git/worktrees/demo-1': Operation not permitted" >&2
    exit 128 ;;
esac
exec ${realGit} "$@"
`,
    );
    chmodSync(join(bin, 'git'), 0o755);

    const result = spawnSync(
      process.execPath,
      [SCRIPT, 'create', 'demo', '1'],
      {
        cwd: main,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      },
    );

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Operation not permitted');
    expect(result.stderr).toContain('sandbox.filesystem.allowWrite');
    expect(result.stderr).toContain(join(main, '.git', 'worktrees'));
  });
});

describe('phase-worktree patch', () => {
  it('lists an add, an edit, a delete, and a mode change, and the patch reproduces them', () => {
    const main = mainRepo({ 'gone.txt': 'bye\n', 'run.sh': 'echo hi\n' });
    const root = createWorktree(main);
    write(join(root, 'added.txt'), 'new\n');
    write(join(root, 'a.txt'), 'a changed\n');
    rmSync(join(root, 'gone.txt'));
    chmodSync(join(root, 'run.sh'), 0o755);

    const result = phaseWorktree(['patch', root], root);
    const patchPath = (result.stdout.split('\n')[0] ?? '').slice(
      'patch: '.length,
    );
    git(main, 'apply', '--binary', patchPath);

    expect(result.stdout.split('\n').slice(1)).toEqual([
      'paths: 4',
      'a.txt',
      'added.txt',
      'gone.txt',
      'run.sh',
      '',
    ]);
    expect(read(join(main, 'added.txt'))).toBe('new\n');
    expect(read(join(main, 'a.txt'))).toBe('a changed\n');
    expect(existsSync(join(main, 'gone.txt'))).toBe(false);
    expect(statSync(join(main, 'run.sh')).mode & EXECUTABLE_BITS).toBe(
      EXECUTABLE_BITS,
    );
  });

  it('counts only edits made after seeding, not the seeded main-checkout changes', () => {
    const main = mainRepo();
    write(join(main, 'a.txt'), 'seeded\n');
    const root = createWorktree(main);
    write(join(root, 'b.txt'), 'phase edit\n');

    const result = phaseWorktree(['patch', root], root);

    expect(result.stdout.split('\n').slice(1)).toEqual([
      'paths: 1',
      'b.txt',
      '',
    ]);
  });

  it('writes an empty patch and exits 0 when nothing changed since seeding', () => {
    const main = mainRepo();
    write(join(main, 'a.txt'), 'seeded\n');
    const root = createWorktree(main);

    const result = phaseWorktree(['patch', root], root);
    const patchPath = (result.stdout.split('\n')[0] ?? '').slice(
      'patch: '.length,
    );

    expect(result.status).toBe(0);
    expect(result.stdout.split('\n')[1]).toBe('paths: 0');
    expect(readFileSync(patchPath)).toHaveLength(0);
  });

  it('refuses a directory phase-worktree did not create', () => {
    const main = mainRepo();

    const result = phaseWorktree(['patch', main], main);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('houserules-base');
  });
});

describe('phase-worktree check', () => {
  it('passes a patch that applies and sits inside the domain', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'src/x.txt'), 'x\n');

    const result = phaseWorktree(
      ['check', patchOf(root), '--domain', 'src'],
      main,
    );

    expect(result).toEqual({
      status: 0,
      stdout: 'check: 1 paths, applies\n',
      stderr: '',
    });
  });

  it('tags a path outside every domain root as outside-domain', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'src/x.txt'), 'x\n');
    write(join(root, 'srcfoo/y.txt'), 'y\n');

    const result = phaseWorktree(
      ['check', patchOf(root), '--domain', 'src/'],
      main,
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('outside-domain srcfoo/y.txt\n');
  });

  it('tags a path whose main-tree contents moved under it as does-not-apply', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'a.txt'), 'from the phase\n');
    write(join(root, 'b.txt'), 'b\n');
    const patchPath = patchOf(root);
    write(join(main, 'a.txt'), 'from the main checkout\n');

    const result = phaseWorktree(['check', patchPath], main);

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('does-not-apply a.txt\n');
  });

  it('still passes when the main tree moved only in a disjoint file', () => {
    const main = mainRepo({ 'b.txt': 'b\n' });
    const root = createWorktree(main);
    write(join(root, 'a.txt'), 'from the phase\n');
    const patchPath = patchOf(root);
    write(join(main, 'b.txt'), 'b moved\n');

    const result = phaseWorktree(['check', patchPath], main);

    expect(result.status).toBe(0);
  });

  it('tags a new file both phases added as does-not-apply once the first patch landed', () => {
    const main = mainRepo();
    const first = createWorktree(main, 'demo', '1');
    const second = createWorktree(main, 'demo', '2');
    write(join(first, 'src/new.txt'), 'from one\n');
    write(join(second, 'src/new.txt'), 'from two\n');
    const secondPatch = patchOf(second);
    phaseWorktree(['apply', patchOf(first)], main);

    const result = phaseWorktree(
      ['check', secondPatch, '--domain', 'src'],
      main,
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('does-not-apply src/new.txt\n');
  });

  it('fails the second lockfile edit and re-seeds a fresh worktree carrying the first', () => {
    const main = mainRepo({ 'pnpm-lock.yaml': 'lockfileVersion: 9\n' });
    const first = createWorktree(main, 'demo', '1');
    const second = createWorktree(main, 'demo', '2');
    write(join(first, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nfrom: one\n');
    write(join(second, 'pnpm-lock.yaml'), 'lockfileVersion: 9\nfrom: two\n');
    const secondPatch = patchOf(second);
    phaseWorktree(['apply', patchOf(first)], main);

    const result = phaseWorktree(
      ['check', secondPatch, '--domain', 'pnpm-lock.yaml'],
      main,
    );
    const removal = phaseWorktree(['remove', second, '--discard'], main);
    const reseeded = createWorktree(main, 'demo', '2');

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('does-not-apply pnpm-lock.yaml\n');
    expect(removal.status).toBe(0);
    expect(read(join(reseeded, 'pnpm-lock.yaml'))).toBe(
      'lockfileVersion: 9\nfrom: one\n',
    );
  });

  it('reports nothing to apply for an empty patch', () => {
    const main = mainRepo();
    const root = createWorktree(main);

    const result = phaseWorktree(['check', patchOf(root)], main);

    expect(result).toEqual({
      status: 0,
      stdout: 'check: 0 paths, nothing to apply\n',
      stderr: '',
    });
  });
});

describe('phase-worktree check, given space-separated domain roots', () => {
  it('reads --domain a b the same as --domain=a,b', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'src/x.txt'), 'x\n');
    write(join(root, 'test/y.txt'), 'y\n');
    write(join(root, 'docs/z.txt'), 'z\n');
    const patch = patchOf(root);

    const comma = phaseWorktree(['check', patch, '--domain=src,test'], main);
    const spaced = phaseWorktree(
      ['check', patch, '--domain', 'src', 'test'],
      main,
    );

    expect(comma.stdout).toBe('outside-domain docs/z.txt\n');
    expect(spaced).toEqual(comma);
  });
});

describe('phase-worktree check, given a rename', () => {
  it('tags the old path of a rename out of a root outside the domain as outside-domain', () => {
    const main = mainRepo({ 'old/moved.txt': 'moved body\n' });
    const root = createWorktree(main);
    moveFile(root, 'old/moved.txt', 'src/moved.txt');

    const result = phaseWorktree(
      ['check', patchOf(root), '--domain', 'src'],
      main,
    );

    expect(result).toEqual({
      status: 1,
      stdout: 'outside-domain old/moved.txt\n',
      stderr: '',
    });
  });
});

describe('phase-worktree apply', () => {
  it('lands two disjoint patches unstaged, with git diff --cached empty', () => {
    const main = mainRepo({ 'b.txt': 'b\n' });
    const first = createWorktree(main, 'demo', '1');
    const second = createWorktree(main, 'demo', '2');
    write(join(first, 'a.txt'), 'from one\n');
    write(join(second, 'b.txt'), 'from two\n');

    const result = phaseWorktree(
      ['apply', patchOf(first), patchOf(second)],
      main,
    );

    expect(result).toEqual({
      status: 0,
      stdout: 'apply: 2 patches applied\n',
      stderr: '',
    });
    expect(read(join(main, 'a.txt'))).toBe('from one\n');
    expect(read(join(main, 'b.txt'))).toBe('from two\n');
    expect(git(main, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('applies none when the second patch fails after the first', () => {
    const main = mainRepo();
    const first = createWorktree(main, 'demo', '1');
    const second = createWorktree(main, 'demo', '2');
    write(join(first, 'a.txt'), 'from one\n');
    write(join(first, 'only-one.txt'), 'one\n');
    write(join(second, 'a.txt'), 'from two\n');
    const before = mainState(main);

    const result = phaseWorktree(
      ['apply', patchOf(first), patchOf(second)],
      main,
    );

    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /^does-not-apply .*demo-2.*houserules\.patch: error: /,
    );
    expect(mainState(main)).toEqual(before);
    expect(read(join(main, 'a.txt'))).toBe('a\n');
  });

  it('treats an empty patch as nothing to do', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    const before = mainState(main);

    const result = phaseWorktree(['apply', patchOf(root)], main);

    expect(result.stdout).toBe('apply: 0 patches applied, nothing to do\n');
    expect(mainState(main)).toEqual(before);
  });

  it('lands a rename, leaving the old path gone and the new one in place', () => {
    const main = mainRepo({ 'old/moved.txt': 'moved body\n' });
    const root = createWorktree(main);
    moveFile(root, 'old/moved.txt', 'src/moved.txt');

    const result = phaseWorktree(['apply', patchOf(root)], main);

    expect(result.stdout).toBe('apply: 1 patches applied\n');
    expect(existsSync(join(main, 'old/moved.txt'))).toBe(false);
    expect(read(join(main, 'src/moved.txt'))).toBe('moved body\n');
  });

  it('lands a rename whose old name git writes quoted', () => {
    const main = mainRepo({ 'say "hi".txt': 'quoted body\n' });
    const root = createWorktree(main);
    moveFile(root, 'say "hi".txt', 'src/hi.txt');

    const result = phaseWorktree(['apply', patchOf(root)], main);

    expect(result.stdout).toBe('apply: 1 patches applied\n');
    expect(existsSync(join(main, 'say "hi".txt'))).toBe(false);
    expect(read(join(main, 'src/hi.txt'))).toBe('quoted body\n');
  });
});

describe('phase-worktree remove', () => {
  it('removes an applied worktree, leaving git worktree list at one line', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'a.txt'), 'from the phase\n');
    phaseWorktree(['apply', patchOf(root)], main);

    const result = phaseWorktree(['remove', root], main);

    expect(result).toEqual({
      status: 0,
      stdout: `remove: ${root}\n`,
      stderr: '',
    });
    expect(existsSync(root)).toBe(false);
    expect(worktreeCount(main)).toBe(1);
  });

  it('removes a worktree with no edits since seeding', () => {
    const main = mainRepo();
    const root = createWorktree(main);

    const result = phaseWorktree(['remove', root], main);

    expect(result.status).toBe(0);
    expect(worktreeCount(main)).toBe(1);
  });

  it('refuses a worktree whose current patch was never applied', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'a.txt'), 'unapplied\n');

    const result = phaseWorktree(['remove', root], main);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('--discard');
    expect(existsSync(root)).toBe(true);
  });

  it('refuses a worktree edited again after its patch was applied', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'a.txt'), 'first\n');
    phaseWorktree(['apply', patchOf(root)], main);
    write(join(root, 'a.txt'), 'second\n');

    const result = phaseWorktree(['remove', root], main);

    expect(result.status).toBe(1);
  });

  it('removes an unapplied worktree when --discard is passed', () => {
    const main = mainRepo();
    const root = createWorktree(main);
    write(join(root, 'a.txt'), 'unapplied\n');

    const result = phaseWorktree(['remove', root, '--discard'], main);

    expect(result.status).toBe(0);
    expect(worktreeCount(main)).toBe(1);
  });

  it('refuses a root outside .claude/worktrees', () => {
    const main = mainRepo();
    const elsewhere = realpathSync(
      mkdtempSync(join(tmpdir(), 'phase-worktree-elsewhere-')),
    );
    git(main, 'worktree', 'add', '-q', '--detach', elsewhere, 'HEAD');

    const result = phaseWorktree(['remove', elsewhere, '--discard'], main);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('outside');
    expect(existsSync(elsewhere)).toBe(true);
  });
});
