import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { repoPath } from '../repo-root.ts';

const MODULE_URL = pathToFileURL(
  join(import.meta.dirname, '..', 'repo-root.ts'),
).href;

describe('repoPath', () => {
  it('resolves a path against the checkout root', () => {
    const workspace = readFileSync(repoPath('pnpm-workspace.yaml'), 'utf8');

    expect(workspace).toContain("- 'packages/*'");
  });

  it('places this package under packages/internal', () => {
    const manifest = JSON.parse(
      readFileSync(repoPath('packages', 'internal', 'package.json'), 'utf8'),
    ) as { name: string };

    expect(manifest.name).toBe('@houserules/internal');
  });

  it('loads under plain node with no build step', () => {
    const printed = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `const { repoPath } = await import(${JSON.stringify(MODULE_URL)}); console.log(repoPath('pnpm-workspace.yaml'));`,
      ],
      { encoding: 'utf8' },
    );

    expect(printed.trim()).toBe(repoPath('pnpm-workspace.yaml'));
  });
});
