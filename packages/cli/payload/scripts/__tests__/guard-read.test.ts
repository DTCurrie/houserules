import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { readGuardRefusalFor } from '../guard-read.mjs';
import { useInstalledRepo } from '#test/repo';
import { runScript } from '#test/run';
import { editHouseConfig, dispatchedScriptsFor } from '#test/installed-tree';
import { readToolInput } from '#test/hook-input';

const CONFIG = {
  enabled: true,
  maxBytes: 500000,
  denyGlobs: ['pnpm-lock.yaml'],
};

describe('readGuardRefusalFor', () => {
  it('returns null for a bounded read (limit set) of an otherwise-denied file', () => {
    expect(
      readGuardRefusalFor('pnpm-lock.yaml', undefined, 40, '/repo', 10, CONFIG),
    ).toBeNull();
  });

  it('returns null for a bounded read (offset set) of an otherwise-denied file', () => {
    expect(
      readGuardRefusalFor('pnpm-lock.yaml', 10, undefined, '/repo', 10, CONFIG),
    ).toBeNull();
  });

  it('returns null when the guard is disabled', () => {
    expect(
      readGuardRefusalFor('pnpm-lock.yaml', undefined, undefined, '/repo', 10, {
        ...CONFIG,
        enabled: false,
      }),
    ).toBeNull();
  });

  it('returns null with no file path at all', () => {
    expect(
      readGuardRefusalFor('', undefined, undefined, '/repo', 10, CONFIG),
    ).toBeNull();
  });

  it('refuses an unbounded read matching a deny glob, naming the pattern', () => {
    const refusal = readGuardRefusalFor(
      '/repo/pnpm-lock.yaml',
      undefined,
      undefined,
      '/repo',
      10,
      CONFIG,
    );
    expect(refusal).toContain(
      'matches a generated/denylisted pattern (pnpm-lock.yaml)',
    );
  });

  it('refuses an unbounded read once the file exceeds maxBytes, naming the sizes', () => {
    const refusal = readGuardRefusalFor(
      '/repo/src/main.ts',
      undefined,
      undefined,
      '/repo',
      6000,
      { enabled: true, maxBytes: 5 },
    );
    expect(refusal).toContain('is large (6 KB > 0 KB)');
  });

  it('returns null for an unbounded read of a normal small file that matches no glob', () => {
    expect(
      readGuardRefusalFor(
        '/repo/src/main.ts',
        undefined,
        undefined,
        '/repo',
        10,
        CONFIG,
      ),
    ).toBeNull();
  });
});

describe('readGuardRefusalFor, given an image', () => {
  const sizeConfig = {
    enabled: true,
    maxBytes: 500000,
    denyGlobs: ['snapshots/**'],
  };

  function refuse(filePath: string, size: number): string | null {
    return readGuardRefusalFor(
      filePath,
      undefined,
      undefined,
      '/repo',
      size,
      sizeConfig,
    );
  }

  it.each(['shot.png', 'shot.JPG', 'shot.jpeg', 'shot.Gif', 'shot.webp'])(
    'tells an oversized %s to be read as a downscaled copy',
    (name) => {
      expect(refuse(`/repo/${name}`, 600000)).toBe(
        `houserules read guard: ${name} is large (586 KB > 488 KB). Don't read it whole — ` +
          'save a downscaled copy under 488 KB in the scratchpad, then Read that copy.\n',
      );
    },
  );

  it('points a denylisted image at its source or a copy the pattern misses', () => {
    expect(refuse('/repo/snapshots/home.png', 10)).toBe(
      "houserules read guard: snapshots/home.png matches a generated/denylisted pattern (snapshots/**). Don't read it whole — " +
        'read what generates it instead. If you need to see it, save a copy under 488 KB in the scratchpad, under a name the pattern does not match, then Read that copy.\n',
    );
  });

  it('keeps the grep advice for an oversized svg, since it is text', () => {
    expect(refuse('/repo/icon.svg', 600000)).toBe(
      "houserules read guard: icon.svg is large (586 KB > 488 KB). Don't read it whole — " +
        "grep for what you need (`grep -n '<pattern>' icon.svg`) then Read with offset+limit, " +
        'or re-run this Read with an explicit limit if you truly need a window.\n',
    );
  });
});

describe('guard-read.mjs', () => {
  const GUARD = '.claude/scripts/guard-read.mjs';
  let root: string;

  beforeEach(() => {
    root = useInstalledRepo('pnpm-monorepo', { modules: 'read-guard' });
  });

  it('installs the guard script and wires it into a PreToolUse(Read) hook', () => {
    expect(
      existsSync(join(root, GUARD)),
      `${GUARD} exists after installing the read-guard module`,
    ).toBe(true);
    expect(
      dispatchedScriptsFor(root, 'PreToolUse'),
      'the PreToolUse dispatch wiring lists guard-read.mjs',
    ).toContain('guard-read.mjs');
  });

  it('blocks an unbounded read of a denylisted lockfile', () => {
    const r = runScript(
      root,
      GUARD,
      readToolInput({ file_path: 'pnpm-lock.yaml' }),
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/read guard/);
  });

  it('allows a bounded read of the same denylisted file, since an offset/limit read is targeted', () => {
    const r = runScript(
      root,
      GUARD,
      readToolInput({ file_path: 'pnpm-lock.yaml', limit: 40 }),
    );
    expect(r.status, r.stderr).toBe(0);
  });

  it('allows an unbounded read of a normal small source file', () => {
    const r = runScript(
      root,
      GUARD,
      readToolInput({ file_path: 'apps/studio/src/main.ts' }),
    );
    expect(r.status, r.stderr).toBe(0);
  });

  it('blocks a whole-file read once the file exceeds the configured maxBytes', () => {
    editHouseConfig(root, (c) => {
      c.readGuard = { maxBytes: 5 };
    });
    const r = runScript(
      root,
      GUARD,
      readToolInput({ file_path: 'apps/studio/src/main.ts' }),
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/large/);
  });
});
