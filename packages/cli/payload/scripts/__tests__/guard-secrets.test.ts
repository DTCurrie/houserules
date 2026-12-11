import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

import { formatSecretsRefusal } from '@houserules/payload/secret-files';
import { useInstalledRepo } from '#test/repo';
import { runScript } from '#test/run';
import { editHouseConfig, dispatchedScriptsFor } from '#test/installed-tree';
import { readToolInput } from '#test/hook-input';

describe('guard-secrets.mjs', () => {
  const GUARD = '.claude/scripts/guard-secrets.mjs';
  let root: string;

  beforeEach(() => {
    root = useInstalledRepo('pnpm-monorepo');
  });

  it('installs the guard script and wires it into PreToolUse on a default install', () => {
    expect(
      existsSync(join(root, GUARD)),
      `${GUARD} exists with no optional module selected`,
    ).toBe(true);
    expect(
      dispatchedScriptsFor(root, 'PreToolUse'),
      'the PreToolUse dispatch wiring lists guard-secrets.mjs',
    ).toContain('guard-secrets.mjs');
  });

  it.each([
    { file_path: '.env.local', name: '.env.local' },
    { file_path: 'certs/server.pem', name: 'certs/server.pem' },
    { file_path: '.env.local', limit: 5, name: '.env.local' },
    { file_path: 'certs/server.pem', offset: 2, name: 'certs/server.pem' },
  ])(
    'refuses a read of $file_path with limit $limit and offset $offset',
    ({ name, ...input }) => {
      const r = runScript(root, GUARD, readToolInput(input));

      expect(r.status).toBe(2);
      expect(r.stderr).toBe(formatSecretsRefusal(name));
    },
  );

  it('names a secrets file under the repo by its repo-relative path', () => {
    const r = runScript(
      root,
      GUARD,
      readToolInput({
        file_path: join(realpathSync(root), 'apps/web/.env.local'),
      }),
    );

    expect(r.status).toBe(2);
    expect(r.stderr).toBe(formatSecretsRefusal('apps/web/.env.local'));
  });

  it.each(['.env.example', 'package.json'])('allows a read of %s', (path) => {
    const r = runScript(root, GUARD, readToolInput({ file_path: path }));

    expect(r.status, r.stderr).toBe(0);
  });

  it('refuses a read matching an extra pattern from guard.secretFiles.patterns', () => {
    editHouseConfig(root, (c) => {
      c.guard = { secretFiles: { patterns: ['*.secret'] } };
    });

    const r = runScript(
      root,
      GUARD,
      readToolInput({ file_path: 'deploy/prod.secret' }),
    );

    expect(r.status).toBe(2);
    expect(r.stderr).toBe(formatSecretsRefusal('deploy/prod.secret'));
  });

  it('allows a read of .env.local when guard.secretFiles.mode is off', () => {
    editHouseConfig(root, (c) => {
      c.guard = { secretFiles: { mode: 'off' } };
    });

    const r = runScript(
      root,
      GUARD,
      readToolInput({ file_path: '.env.local' }),
    );

    expect(r.status, r.stderr).toBe(0);
  });
});
