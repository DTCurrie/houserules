import { describe, expect, it } from 'vitest';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { linkInstalledChangesetsCli } from '#test/changesets-cli';
import { useInstalledRepo } from '#test/repo';
import { runIn, runScript } from '#test/run';
import {
  checkPackageDrift,
  parseDeclaredPackages,
} from '../changeset-gate.mjs';

const SCRIPT = '.claude/scripts/changeset-gate.mjs';
const PLUGIN_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const INSTALLED_CHANGESETS_CLI = dirname(
  createRequire(import.meta.url).resolve('@changesets/cli/package.json'),
);

const PACKAGE_DIRS = ['games/cityville', 'apps/studio'];

/** The shared fixture's packages are private, which the gate skips, so each test flips them. */
function installChangesets(): string {
  const root = useInstalledRepo('pnpm-monorepo', {
    modules: 'cs/changesets',
    plugins: [{ name: PLUGIN_ROOT, alias: 'cs' }],
  });
  for (const dir of PACKAGE_DIRS) {
    rewritePackageJson(root, dir, (pkg) => {
      pkg.private = false;
    });
  }
  runIn(root, 'git', ['add', '-A']);
  runIn(root, 'git', ['commit', '-qm', 'chore: publishable packages']);
  return root;
}

function rewritePackageJson(
  root: string,
  dir: string,
  mutate: (pkg: Record<string, unknown>) => void,
): void {
  const path = join(root, dir, 'package.json');
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  mutate(pkg);
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
}

function writeToolFragment(root: string, manifestIgnoreKeys: string[]): void {
  mkdirSync(join(root, '.claude/extensions'), { recursive: true });
  writeFileSync(
    join(root, '.claude/extensions/wireit.json'),
    JSON.stringify({ manifestIgnoreKeys }),
  );
}

function words(n: number): string {
  return Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
}

describe('parseDeclaredPackages', () => {
  it('reads the names between the frontmatter fences', () => {
    expect(
      parseDeclaredPackages('---\n"@fix/cityville": patch\n---\n\nMore.\n'),
    ).toEqual(['@fix/cityville']);
  });

  it('reads a quoted name declared none', () => {
    expect(
      parseDeclaredPackages('---\n"@fix/studio": none\n---\n\nMore.\n'),
    ).toEqual(['@fix/studio']);
  });

  it('reads an unquoted name declared none', () => {
    expect(
      parseDeclaredPackages('---\nstudio-app: none\n---\n\nMore.\n'),
    ).toEqual(['studio-app']);
  });

  it('reads none beside patch in one changeset', () => {
    expect(
      parseDeclaredPackages(
        '---\n"@fix/cityville": patch\n"@fix/studio": none\n---\n\nMore.\n',
      ),
    ).toEqual(['@fix/cityville', '@fix/studio']);
  });

  it('returns nothing for a body with no frontmatter fence', () => {
    expect(parseDeclaredPackages('More.\n')).toEqual([]);
  });
});

describe('checkPackageDrift', () => {
  it('flags a package the diff touches that the pending changeset does not declare', () => {
    const report = checkPackageDrift(
      [{ id: 'kit-abc123', declaredPkgs: ['@fix/cityville'] }],
      ['@fix/cityville', '@fix/studio'],
      [],
    );

    expect(report.findings).toEqual([
      {
        rule: 'changeset-gate/h5-package-drift',
        level: 'error',
        file: '.changeset/kit-abc123.md',
        line: null,
        msg: 'No pending changeset declares @fix/studio, which the current diff touches. Amend the changeset covering this feature, or add one.',
      },
    ]);
  });

  it('reports nothing when a sibling changeset declares the package', () => {
    const report = checkPackageDrift(
      [
        { id: 'kit-abc123', declaredPkgs: ['@fix/cityville'] },
        { id: 'kit-def456', declaredPkgs: ['@fix/studio'] },
      ],
      ['@fix/cityville', '@fix/studio'],
      [],
    );

    expect(report.findings).toEqual([]);
  });

  it('reports nothing when a settled changeset from an earlier turn declares the package', () => {
    const report = checkPackageDrift(
      [{ id: 'kit-new', declaredPkgs: ['@fix/cityville'] }],
      ['@fix/cityville', '@fix/studio'],
      [{ id: 'kit-settled', declaredPkgs: ['@fix/studio'] }],
    );

    expect(report.findings).toEqual([]);
  });

  it('reports nothing when every touched package is declared', () => {
    const report = checkPackageDrift(
      [{ id: 'kit-abc123', declaredPkgs: ['@fix/cityville', '@fix/studio'] }],
      ['@fix/cityville', '@fix/studio'],
      [],
    );

    expect(report.findings).toEqual([]);
  });
});

describe('changeset-gate.mjs', () => {
  it('exits 0 when nothing pending is new and no transcript is given', () => {
    const root = installChangesets();
    const r = runScript(root, SCRIPT, { input: '{}' });
    expect(r.status, r.stderr).toBe(0);
  });

  it('exits 0 with empty stderr on a clean tree holding one committed changeset', () => {
    const root = installChangesets();
    writeFileSync(
      join(root, '.changeset/kit-settled.md'),
      '---\n"@fix/cityville": patch\n---\n\nMore.\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville, with changeset']);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('exits 0 with empty stderr when .changeset/ holds no changeset file', () => {
    const root = installChangesets();

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('stays silent on a new changeset whose summary is 21 words, since the cap is checked at write time', () => {
    const root = installChangesets();
    writeFileSync(
      join(root, '.changeset/kit-long.md'),
      `---\n"@fix/cityville": patch\n---\n\n${words(21)}\n`,
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('exits 2 naming the extra package when a freshly written changeset omits a touched package', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-drift.md'),
      '---\n"@fix/cityville": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/h5-package-drift/);
    expect(r.stderr).toMatch(/@fix\/studio/);
  });

  it('stays silent when the freshly written changeset declares every touched package', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'games/cityville/src/game.ts'),
      'export const more = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-ok.md'),
      '---\n"@fix/cityville": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('counts a touched package declared none as declared', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'games/cityville/src/game.ts'),
      'export const more = 2;\n',
    );
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-none.md'),
      '---\n"@fix/cityville": patch\n"@fix/studio": none\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('passes a changeset whose only line is none for the touched package', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'games/cityville/src/game.ts'),
      'export const more = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-only-none.md'),
      '---\n"@fix/cityville": none\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('raises nothing for a none line naming a package the diff does not touch', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'games/cityville/src/game.ts'),
      'export const more = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-untouched-none.md'),
      '---\n"@fix/cityville": patch\n"@fix/studio": none\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('ignores an already-committed changeset even when a later change touches a different package', () => {
    const root = installChangesets();
    writeFileSync(
      join(root, '.changeset/kit-settled.md'),
      '---\n"@fix/cityville": patch\n---\n\nMore.\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'feat: cityville, with changeset']);
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('ignores a package whose only dirty diff is its package.json wireit block', () => {
    const root = installChangesets();
    writeToolFragment(root, ['wireit']);
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.wireit = { build: { files: ['src/**', '!**/__tests__/**'] } };
    });
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-wireit.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('ignores a wireit-only package.json edit committed on a branch', () => {
    const root = installChangesets();
    runIn(root, 'git', ['checkout', '-qb', 'feature']);
    writeToolFragment(root, ['wireit']);
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.wireit = { build: { files: ['src/**'] } };
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: wireit globs']);
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-wireit.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('still counts a package.json edit that reaches past the wireit block', () => {
    const root = installChangesets();
    writeToolFragment(root, ['wireit']);
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.wireit = { build: { files: ['src/**'] } };
      pkg.version = '0.2.0';
    });
    writeFileSync(
      join(root, '.changeset/kit-real.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('counts a wireit-only package.json edit when no tool fragment names the key', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.wireit = { build: { files: ['src/**'] } };
    });
    writeFileSync(
      join(root, '.changeset/kit-real.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('counts a wireit-only package.json edit when the fragment names a different key', () => {
    const root = installChangesets();
    writeToolFragment(root, ['nx']);
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.wireit = { build: { files: ['src/**'] } };
    });
    writeFileSync(
      join(root, '.changeset/kit-real.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('ignores a package-root CLAUDE.md the files list does not ship', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.files = ['src'];
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: files list']);
    writeFileSync(
      join(root, 'games/cityville/CLAUDE.md'),
      '# cityville\n\nRepo docs.\n',
    );
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-docs.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('still counts a package-root doc the files list names', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.files = ['src', 'CONVENTIONS.md'];
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: files list']);
    writeFileSync(
      join(root, 'games/cityville/CONVENTIONS.md'),
      '# Conventions\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-conventions.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('still counts a README.md edit the files list omits, since npm packs it regardless', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.files = ['src'];
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: files list']);
    writeFileSync(join(root, 'games/cityville/README.md'), '# cityville\n');
    writeFileSync(
      join(root, '.changeset/kit-readme.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('counts a package-root CLAUDE.md when package.json has no files list', () => {
    const root = installChangesets();
    writeFileSync(
      join(root, 'games/cityville/CLAUDE.md'),
      '# cityville\n\nRepo docs.\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-nofiles.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('ignores a tsconfig-only diff', () => {
    const root = installChangesets();
    writeFileSync(
      join(root, 'games/cityville/tsconfig.build.json'),
      '{"exclude":["src/**/__tests__/**"]}\n',
    );
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-tsconfig.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('exits 0 when stop_hook_active is set', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-drift.md'),
      '---\n"@fix/cityville": patch\n---\n\nMore.\n',
    );

    const r = runScript(root, SCRIPT, {
      input: '{"stop_hook_active":true}',
    });

    expect(r.status).toBe(0);
  });
});

function driftedRepo(): string {
  const root = installChangesets();
  appendFileSync(
    join(root, 'apps/studio/src/main.ts'),
    'export const two = 2;\n',
  );
  writeFileSync(
    join(root, '.changeset/kit-drift.md'),
    '---\n"@fix/cityville": patch\n---\n\nMore.\n',
  );
  return root;
}

describe('changeset-gate.mjs, turn tool uses', () => {
  function payloadWithTools(root: string, toolNames: string[]): string {
    const path = join(root, 'transcript.jsonl');
    const records = [
      { type: 'user', message: { role: 'user', content: 'do the thing' } },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: toolNames.map((name, i) => ({
            type: 'tool_use',
            id: `toolu_${i}`,
            name,
            input: {},
          })),
        },
      },
    ];
    writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n'));
    return JSON.stringify({ transcript_path: path });
  }

  it('exits 0 silently on a drifted repo when the turn used only Read', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, {
      input: payloadWithTools(root, ['Read']),
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('still flags the drift when the turn used Edit', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, {
      input: payloadWithTools(root, ['Edit']),
    });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/h5-package-drift/);
  });

  it('still flags the drift when the payload has no transcript_path', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/h5-package-drift/);
  });
});

describe('changeset-gate.mjs, live background work', () => {
  it('stays silent on a drifted repo while background_tasks is non-empty', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, {
      input: JSON.stringify({ background_tasks: [{}] }),
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('flags the drift when background_tasks is an empty array', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, {
      input: JSON.stringify({ background_tasks: [] }),
    });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/h5-package-drift/);
  });
});

describe('changeset-gate.mjs, packages and files that ship nothing', () => {
  function declareStudioOnly(root: string): void {
    writeFileSync(
      join(root, '.changeset/kit-studio.md'),
      '---\n"@fix/studio": patch\n---\n\nMore.\n',
    );
  }

  function touchCityville(root: string): void {
    appendFileSync(
      join(root, 'games/cityville/src/game.ts'),
      'export const x = 1;\n',
    );
  }

  function writeIgnore(root: string, ignore: string[]): void {
    writeIgnoreWithoutChangesets(root, ignore);
    linkInstalledChangesetsCli(root, INSTALLED_CHANGESETS_CLI);
  }

  function writeIgnoreWithoutChangesets(root: string, ignore: string[]): void {
    writeFileSync(
      join(root, '.changeset/config.json'),
      JSON.stringify({ ignore }),
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: changesets config']);
  }

  it('exits 2 naming the install fix when the ignore list has entries and changesets is not resolvable', () => {
    const root = installChangesets();
    writeIgnoreWithoutChangesets(root, ['@fix/cityville']);
    touchCityville(root);
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(
      /@changesets\/config is not resolvable from this repo[\s\S]*pnpm add -D -w @changesets\/cli/,
    );
  });

  it('stays silent for a package the changesets ignore list names', () => {
    const root = installChangesets();
    writeIgnore(root, ['@fix/cityville']);
    touchCityville(root);
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/cityville/);
  });

  it('honors a scope glob in the changesets ignore list', () => {
    const root = installChangesets();
    writeIgnore(root, ['@fix/*']);
    touchCityville(root);
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('still flags the package when the ignore list names only another one', () => {
    const root = installChangesets();
    writeIgnore(root, ['@fix/studio']);
    touchCityville(root);
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('does not throw on a malformed changesets config', () => {
    const root = installChangesets();
    writeFileSync(join(root, '.changeset/config.json'), '{not json');
    touchCityville(root);
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('stays silent for a private package', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.private = true;
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: private']);
    touchCityville(root);
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('ignores a root eslint.config.js the files list does not ship', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.files = ['dist'];
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: files list']);
    writeFileSync(
      join(root, 'games/cityville/eslint.config.js'),
      'export default [];\n',
    );
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('counts a root js file the files list names', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.files = ['dist', 'fonts.js'];
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: files list']);
    writeFileSync(
      join(root, 'games/cityville/fonts.js'),
      'export default [];\n',
    );
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('counts a root eslint.config.js when package.json has no files list', () => {
    const root = installChangesets();
    writeFileSync(
      join(root, 'games/cityville/eslint.config.js'),
      'export default [];\n',
    );
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/cityville/);
  });

  it('ignores an edited fixture under a top-level test directory the files list does not ship', () => {
    const root = installChangesets();
    rewritePackageJson(root, 'games/cityville', (pkg) => {
      pkg.files = ['dist'];
    });
    mkdirSync(join(root, 'games/cityville/test'));
    writeFileSync(
      join(root, 'games/cityville/test/fixture.ts'),
      'export const world = 1;\n',
    );
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'chore: files list and fixture']);
    appendFileSync(
      join(root, 'games/cityville/test/fixture.ts'),
      'export const moon = 2;\n',
    );
    declareStudioOnly(root);

    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });

  it('silences a path matching changesets.gateIgnore that would otherwise fire', () => {
    const root = installChangesets();
    touchCityville(root);
    declareStudioOnly(root);
    expect(runScript(root, SCRIPT, { input: '{}' }).status).toBe(2);

    const configPath = join(root, '.claude/houserules.config.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
    config.changesets = { gateIgnore: ['games/cityville/src/**'] };
    writeFileSync(configPath, JSON.stringify(config));
    const r = runScript(root, SCRIPT, { input: '{}' });

    expect(r.status, r.stderr).toBe(0);
  });
});

describe('changeset-gate.mjs, scoping h5 to the turn', () => {
  const LONG_AGO = new Date('2026-01-01T00:00:00.000Z');
  const PROMPT_AT = '2026-01-01T01:00:00.000Z';
  const AFTER_PROMPT = new Date('2026-01-01T02:00:00.000Z');

  function transcript(root: string, timestamp: string | undefined): string {
    const path = join(root, 'transcript.jsonl');
    const records = [
      {
        type: 'user',
        timestamp,
        message: { role: 'user', content: 'do the thing' },
      },
      {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_0', name: 'Edit', input: {} },
          ],
        },
      },
    ];
    writeFileSync(
      path,
      records.map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    return JSON.stringify({ transcript_path: path });
  }

  function driftedWithChangesetAt(at: Date): string {
    const root = installChangesets();
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    const file = join(root, '.changeset/kit-drift.md');
    writeFileSync(file, '---\n"@fix/cityville": patch\n---\n\nMore.\n');
    utimesSync(file, at, at);
    return root;
  }

  it('does not judge a changeset written before the prompt', () => {
    const root = driftedWithChangesetAt(LONG_AGO);

    const r = runScript(root, SCRIPT, {
      input: transcript(root, PROMPT_AT),
    });

    expect(r.status, r.stderr).toBe(0);
  });

  it('judges a changeset written after the prompt', () => {
    const root = driftedWithChangesetAt(AFTER_PROMPT);

    const r = runScript(root, SCRIPT, {
      input: transcript(root, PROMPT_AT),
    });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/studio/);
  });

  it('counts a changeset written before the prompt as covering its package', () => {
    const root = driftedWithChangesetAt(AFTER_PROMPT);
    const settled = join(root, '.changeset/kit-settled.md');
    writeFileSync(settled, '---\n"@fix/studio": patch\n---\n\nEarlier.\n');
    utimesSync(settled, LONG_AGO, LONG_AGO);

    const r = runScript(root, SCRIPT, {
      input: transcript(root, PROMPT_AT),
    });

    expect(r.status, r.stderr).toBe(0);
  });

  it('falls back to every branch changeset when the prompt has no timestamp', () => {
    const root = driftedWithChangesetAt(LONG_AGO);

    const r = runScript(root, SCRIPT, {
      input: transcript(root, undefined),
    });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/studio/);
  });
});

describe('changeset-gate.mjs, rejected edits', () => {
  const PROMPT_AT = '2026-01-01T01:00:00.000Z';

  function toolUse(id: string, name: string, filePath: string) {
    return {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id, name, input: { file_path: filePath } },
        ],
      },
    };
  }

  function rejection(id: string) {
    return {
      type: 'user',
      permissionDecision: { decision: 'reject' },
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            is_error: true,
            content: 'The user rejected this tool use.',
          },
        ],
      },
    };
  }

  function acceptance(id: string) {
    return {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
      },
    };
  }

  function payloadFor(root: string, records: object[]): string {
    const path = join(root, 'transcript.jsonl');
    const prompt = {
      type: 'user',
      timestamp: PROMPT_AT,
      message: { role: 'user', content: 'do the thing' },
    };
    writeFileSync(
      path,
      [prompt, ...records].map((r) => JSON.stringify(r)).join('\n') + '\n',
    );
    return JSON.stringify({ transcript_path: path });
  }

  it('exits 0 on a drifted tree when the only edit of the turn was rejected', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, {
      input: payloadFor(root, [
        toolUse('toolu_1', 'Edit', 'apps/studio/src/main.ts'),
        rejection('toolu_1'),
      ]),
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('flags the same drifted tree when that edit was accepted', () => {
    const root = driftedRepo();

    const r = runScript(root, SCRIPT, {
      input: payloadFor(root, [
        toolUse('toolu_1', 'Edit', 'apps/studio/src/main.ts'),
        acceptance('toolu_1'),
      ]),
    });

    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/@fix\/studio/);
  });

  it('judges the real tree, not a later rejected edit, after a changeset written this turn', () => {
    const root = installChangesets();
    appendFileSync(
      join(root, 'apps/studio/src/main.ts'),
      'export const two = 2;\n',
    );
    writeFileSync(
      join(root, '.changeset/kit-studio.md'),
      '---\n"@fix/studio": patch\n---\n\nStudio.\n',
    );

    const r = runScript(root, SCRIPT, {
      input: payloadFor(root, [
        toolUse('toolu_1', 'Write', join(root, '.changeset/kit-studio.md')),
        acceptance('toolu_1'),
        toolUse('toolu_2', 'Edit', 'games/cityville/src/main.ts'),
        rejection('toolu_2'),
      ]),
    });

    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
  });
});
