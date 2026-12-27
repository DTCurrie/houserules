import { beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { useInstalledRepo, useRepo } from '#test/repo';
import { runCli, runIn, runScript } from '#test/run';
import {
  dispatchedScriptsFor,
  editHouseConfig,
  hookCommandsFor,
  houseConfigPath,
  manifestOf,
  readJson,
  settingsOf,
  writeManifest,
} from '#test/installed-tree';
import { recordedCalls, stubRunner } from '#test/runner-stub';
import { makeAnswers, makeCtx, makeTarget } from '#test/ctx-builder';
import { defaultEnabled, plan } from '../lint-fix.js';

function planWith(onSubagentStop?: boolean) {
  const ctx = makeCtx({
    rootPkg: { name: 'my-repo', scripts: { 'lint:fix': 'eslint --fix .' } },
    targets: [],
  });
  ctx.claude.houseConfig = {
    version: 2,
    packageManager: 'npm',
    targets: [],
    fix: {
      runner: 'npm',
      filterFlag: '',
      runScriptPrefix: ['run'],
      commands: ['lint:fix'],
      ...(onSubagentStop === undefined ? {} : { onSubagentStop }),
    },
  };
  return plan(ctx, makeAnswers({ targets: [] }));
}

function newInstall(
  scripts: Record<string, string>,
  hasExistingConfig = false,
) {
  const ctx = makeCtx({
    packageManager: { name: 'pnpm', source: 'lockfile' },
    rootPkg: { name: 'my-repo', scripts },
    targets: [
      {
        name: 'core',
        prefix: 'CORE',
        packageName: 'my-repo',
        pathPrefix: '',
        sourcePath: 'src',
        label: 'Core',
        fixCommands: ['lint:fix', 'format'],
      },
    ],
  });
  if (hasExistingConfig)
    ctx.claude.houseConfig = {
      version: 2,
      packageManager: 'pnpm',
      targets: [],
      fix: {
        runner: 'pnpm',
        filterFlag: '',
        runScriptPrefix: ['run'],
        commands: ['lint:fix', 'format'],
      },
    };
  return plan(ctx, makeAnswers({ targets: ctx.targets }));
}

function passPathsAdvises(actions: ReturnType<typeof plan>) {
  return actions.filter(
    (a) => a.kind === 'advise' && a.text.includes('fix.passPaths'),
  );
}

function newInstallAdvises(scripts: Record<string, string>) {
  const ctx = makeCtx({
    packageManager: { name: 'pnpm', source: 'lockfile' },
    rootPkg: { name: 'my-repo', scripts },
    targets: [
      {
        name: 'core',
        prefix: 'CORE',
        packageName: 'my-repo',
        pathPrefix: '',
        sourcePath: 'src',
        label: 'Core',
        fixCommands: ['lint:fix', 'format'],
      },
    ],
  });
  return plan(ctx, makeAnswers({ targets: ctx.targets })).filter(
    (a): a is Extract<typeof a, { kind: 'advise' }> => a.kind === 'advise',
  );
}

function rewriteScripts(root: string): void {
  const pkgPath = join(root, 'package.json');
  const pkg = readJson<{ scripts: Record<string, string> }>(pkgPath);
  pkg.scripts['lint:fix'] = 'eslint --fix';
  pkg.scripts.format = 'prettier --write';
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
  runIn(root, 'git', ['add', '-A']);
  runIn(root, 'git', ['commit', '-qm', 'path-taking scripts']);
}

function hookScripts(
  actions: ReturnType<typeof plan>,
  event: 'Stop' | 'SubagentStop',
): string[] {
  const commands: string[] = [];
  for (const action of actions) {
    if (action.kind !== 'merge-settings') continue;
    for (const group of action.fragment.hooks?.[event] ?? [])
      for (const hook of group.hooks) commands.push(hook.command);
  }
  return commands;
}

function stopHookScripts(actions: ReturnType<typeof plan>): string[] {
  return hookScripts(actions, 'Stop');
}

describe('lint-fix without a detected fix command', () => {
  let root: string;
  let result: ReturnType<typeof runCli>;

  beforeEach(() => {
    root = useRepo('npm-single');
    const pkgPath = join(root, 'package.json');
    const pkg = readJson<{ scripts: Record<string, string> }>(pkgPath);
    delete pkg.scripts['lint:fix'];
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'drop lint:fix']);

    result = runCli(['init', '--yes', '--modules=lint-fix', root]);
  });

  it('exits 0', () => {
    expect(result.status, result.stderr).toBe(0);
  });

  it('still ships the fix script', () => {
    expect(
      existsSync(join(root, '.claude/scripts/lint-format-fix.mjs')),
      'fix script shipped',
    ).toBe(true);
  });

  it('does not wire the script into the Stop hook, since it would run a nonexistent target', () => {
    const stopHookCommands = [
      ...hookCommandsFor(settingsOf(root), 'Stop'),
      ...dispatchedScriptsFor(root, 'Stop'),
    ];
    expect(
      stopHookCommands.some((c) => c.includes('lint-format-fix.mjs')),
      'not wired into the Stop hook',
    ).toBe(false);
  });

  it('advises in stdout that no target has a detected fix command', () => {
    expect(result.stdout).toMatch(/no target has a detected fix command/);
  });

  it('does not have doctor warn about the deliberate wiring gap', () => {
    const doc = runCli(['doctor', root]);
    expect(doc.status, doc.stdout).toBe(0);
    expect(doc.stdout).not.toMatch(/lint-format-fix\.mjs not wired/);
  });
});

describe('plan, given a root-scoped fix block whose commands are real root scripts', () => {
  it('wires the Stop hook', () => {
    const ctx = makeCtx({
      rootPkg: { name: 'my-repo', scripts: { 'lint:fix': 'eslint --fix .' } },
      targets: [],
    });
    ctx.claude.houseConfig = {
      version: 2,
      packageManager: 'npm',
      targets: [],
      fix: {
        runner: 'npm',
        filterFlag: '',
        runScriptPrefix: ['run'],
        commands: ['lint:fix'],
      },
    };

    const actions = plan(ctx, makeAnswers({ targets: [] }));

    expect(
      stopHookScripts(actions).some((c) => c.includes('lint-format-fix.mjs')),
      'Stop hook wired',
    ).toBe(true);
  });

  it('reports defaultEnabled as true', () => {
    const ctx = makeCtx({
      rootPkg: { name: 'my-repo', scripts: { 'lint:fix': 'eslint --fix .' } },
      targets: [],
    });
    ctx.claude.houseConfig = {
      version: 2,
      packageManager: 'npm',
      targets: [],
      fix: {
        runner: 'npm',
        filterFlag: '',
        runScriptPrefix: ['run'],
        commands: ['lint:fix'],
      },
    };

    expect(defaultEnabled(ctx), 'defaultEnabled is true').toBe(true);
  });
});

describe('plan, wiring SubagentStop', () => {
  it('wires Stop and not SubagentStop when fix.onSubagentStop is unset', () => {
    const actions = planWith();

    expect(hookScripts(actions, 'Stop')).toHaveLength(1);
    expect(hookScripts(actions, 'SubagentStop')).toEqual([]);
  });

  it('wires Stop and not SubagentStop when fix.onSubagentStop is false', () => {
    const actions = planWith(false);

    expect(hookScripts(actions, 'Stop')).toHaveLength(1);
    expect(hookScripts(actions, 'SubagentStop')).toEqual([]);
  });

  it('wires both events when fix.onSubagentStop is true', () => {
    const actions = planWith(true);

    expect(hookScripts(actions, 'Stop')).toHaveLength(1);
    expect(hookScripts(actions, 'SubagentStop')).toHaveLength(1);
  });
});

describe('update on an install carrying a SubagentStop group the config does not ask for', () => {
  const FIX_SCRIPT = 'lint-format-fix.mjs';
  const PRE_RENAME_COMMAND = `[ -f "$CLAUDE_PROJECT_DIR/.claude/scripts/${FIX_SCRIPT}" ] && exec node "$CLAUDE_PROJECT_DIR/.claude/scripts/${FIX_SCRIPT}" || echo "[kit] ${FIX_SCRIPT} missing. Run: npx agent-kit update"`;
  const USER_COMMAND = 'node ./my-own-subagent-hook.mjs';
  let root: string;

  beforeEach(() => {
    root = useInstalledRepo('pnpm-monorepo');
    const settings = settingsOf(root);
    settings.hooks!.SubagentStop = [
      { hooks: [{ type: 'command', command: PRE_RENAME_COMMAND }] },
      { hooks: [{ type: 'command', command: USER_COMMAND }] },
    ];
    writeFileSync(
      join(root, '.claude/settings.json'),
      JSON.stringify(settings, null, 2),
    );
    // A pre-dispatch install recorded the per-script hook in its signature, which is how
    // update recognizes the seeded group as its own.
    const manifest = manifestOf(root);
    const signature = manifest.settings as {
      hooks: { event: string; matcher: string | null; script: string }[];
    };
    signature.hooks.push({
      event: 'SubagentStop',
      matcher: null,
      script: FIX_SCRIPT,
    });
    writeManifest(root, manifest);
  });

  it('drops the lint-format-fix group and keeps the user hook', () => {
    const result = runCli(['update', root]);

    expect(result.status, result.stderr).toBe(0);
    expect(hookCommandsFor(settingsOf(root), 'SubagentStop')).toEqual([
      USER_COMMAND,
    ]);
  });

  it('keeps the group when fix.onSubagentStop is true', () => {
    editHouseConfig(root, (c) => {
      (c.fix as Record<string, unknown>).onSubagentStop = true;
    });

    const result = runCli(['update', root]);

    expect(result.status, result.stderr).toBe(0);
    expect(
      dispatchedScriptsFor(root, 'SubagentStop'),
      'a lint-format-fix SubagentStop hook is wired',
    ).toContain(FIX_SCRIPT);
  });
});

describe('plan, given a root-scoped fix block whose commands are not real root scripts', () => {
  it('does not wire the Stop hook and advises instead', () => {
    const ctx = makeCtx({
      rootPkg: { name: 'my-repo', scripts: {} },
      targets: [],
    });
    ctx.claude.houseConfig = {
      version: 2,
      packageManager: 'npm',
      targets: [],
      fix: {
        runner: 'npm',
        filterFlag: '',
        runScriptPrefix: ['run'],
        commands: ['lint:fix'],
      },
    };

    const actions = plan(ctx, makeAnswers({ targets: [] }));

    expect(
      stopHookScripts(actions).some((c) => c.includes('lint-format-fix.mjs')),
      'Stop hook not wired',
    ).toBe(false);
    expect(actions.filter((a) => a.kind === 'advise')).not.toEqual([]);
  });

  it('reports defaultEnabled as false', () => {
    const ctx = makeCtx({
      rootPkg: { name: 'my-repo', scripts: {} },
      targets: [],
    });
    ctx.claude.houseConfig = {
      version: 2,
      packageManager: 'npm',
      targets: [],
      fix: {
        runner: 'npm',
        filterFlag: '',
        runScriptPrefix: ['run'],
        commands: ['lint:fix'],
      },
    };

    expect(defaultEnabled(ctx), 'defaultEnabled is false').toBe(false);
  });
});

describe('the per-extension fix-command gate', () => {
  const SCRIPT = '.claude/scripts/lint-format-fix.mjs';
  let root: string;

  beforeEach(() => {
    root = useInstalledRepo('pnpm-monorepo');
    stubRunner(root);
    editHouseConfig(root, (c) => {
      c.fix = {
        runner: './stub-runner.sh',
        filterFlag: '--filter',
        runScriptPrefix: ['run'],
        commands: ['lint:fix', 'format:fix'],
        commandExtensions: { 'lint:fix': ['ts', 'tsx'] },
        passPaths: true,
      };
      const targets = c.targets as Array<{ fixCommands?: string[] }>;
      for (const t of targets) delete t.fixCommands;
    });
    runIn(root, 'git', ['add', '-A']);
    runIn(root, 'git', ['commit', '-qm', 'wip']);
  });

  it('skips a gated command on an edit outside its extensions, but still runs an ungated command', () => {
    writeFileSync(join(root, 'games/cityville/NOTES.md'), '# notes\n');
    const r = runScript(root, SCRIPT, { input: '{}' });
    expect(r.status, r.stderr).toBe(0);
    expect(recordedCalls(root)).toEqual([
      '--filter @fix/cityville format:fix -- NOTES.md',
    ]);
  });

  it('runs a gated command when the edit touches one of its extensions', () => {
    appendFileSync(
      join(root, 'games/cityville/src/game.ts'),
      'export const z=1;\n',
    );
    const r = runScript(root, SCRIPT, { input: '{}' });
    expect(r.status, r.stderr).toBe(0);
    expect(recordedCalls(root).sort()).toEqual([
      '--filter @fix/cityville format:fix -- src/game.ts',
      '--filter @fix/cityville lint:fix -- src/game.ts',
    ]);
  });
});

describe('passPaths default: today', () => {
  const pathScripts = {
    'lint:fix': 'eslint --fix',
    format: 'prettier --write',
  };
  const wholeTree = {
    'lint:fix': 'eslint . --fix',
    format: 'prettier --write .',
  };
  it('advises nothing about fix.passPaths on a new install whose scripts take paths', () => {
    expect(passPathsAdvises(newInstall(pathScripts))).toEqual([]);
  });

  it('advises nothing about fix.passPaths on an existing install with whole-tree scripts', () => {
    expect(passPathsAdvises(newInstall(wholeTree, true))).toEqual([]);
  });

  it('wires Stop once on a new install with whole-tree scripts', () => {
    expect(hookScripts(newInstall(wholeTree), 'Stop')).toHaveLength(1);
  });

  it('seeds fixCommands and wires Stop on the pnpm-single fixture', () => {
    const root = useRepo('pnpm-single');
    const result = runCli(['init', '--yes', '--modules=lint-fix', root]);
    expect(result.status, result.stderr).toBe(0);
    expect(dispatchedScriptsFor(root, 'Stop')).toContain('lint-format-fix.mjs');
    const config = readJson<{ targets: { fixCommands?: string[] }[] }>(
      houseConfigPath(root),
    );
    expect(config.targets[0]?.fixCommands).toEqual(['lint:fix', 'format']);
  });
});

describe('passPaths default: the change', () => {
  it('advises once, naming fix.passPaths and both scripts, for whole-tree scripts', () => {
    const advises = newInstallAdvises({
      'lint:fix': 'eslint . --fix',
      format: 'prettier --write .',
    });
    expect(advises).toHaveLength(1);
    for (const token of [
      'fix.passPaths',
      '"lint:fix"',
      '"format"',
      'eslint --fix',
      'prettier --write',
    ])
      expect(advises[0]?.text).toContain(token);
  });

  it('offers fix.pathTakingCommands as the second remedy', () => {
    const advises = newInstallAdvises({
      'lint:fix': 'markdownlint-cli2 --fix',
      format: 'prettier --write',
    });
    expect(advises).toHaveLength(1);
    expect(advises[0]?.text).toContain('fix.pathTakingCommands');
  });

  it('plans the same actions when an existing install declares a script the built-in check accepts', () => {
    function buildExistingInstallPlan(pathTakingCommands?: string[]) {
      const ctx = makeCtx({
        rootPkg: { name: 'my-repo', scripts: { 'lint:fix': 'eslint --fix' } },
        targets: [makeTarget({ fixCommands: ['lint:fix'] })],
      });
      ctx.claude.houseConfig = {
        version: 2,
        packageManager: 'pnpm',
        targets: [],
        fix: {
          runner: 'pnpm',
          filterFlag: '',
          runScriptPrefix: ['run'],
          commands: ['lint:fix'],
          passPaths: true,
          pathTakingCommands,
        },
      };
      return plan(ctx, makeAnswers({ targets: ctx.targets }));
    }

    expect(buildExistingInstallPlan(['lint:fix'])).toEqual(
      buildExistingInstallPlan(),
    );
  });

  it('advises once, naming only format, for mixed scripts', () => {
    const advises = newInstallAdvises({
      'lint:fix': 'eslint --fix',
      format: 'prettier --write .',
    });
    expect(advises).toHaveLength(1);
    expect(advises[0]?.text).toContain('"format"');
    expect(advises[0]?.text).not.toContain('"lint:fix"');
  });

  it('seeds fix.passPaths true and does not advise when the pnpm-single scripts take paths', () => {
    const root = useRepo('pnpm-single');
    rewriteScripts(root);
    const result = runCli(['init', '--yes', '--modules=lint-fix', root]);
    expect(result.status, result.stderr).toBe(0);
    const config = readJson<{ fix: { passPaths?: boolean } }>(
      houseConfigPath(root),
    );
    expect(config.fix.passPaths).toBe(true);
    expect(result.stdout).not.toContain('fix.passPaths');
  });

  it('seeds no passPaths key and advises when the pnpm-single scripts are whole-tree', () => {
    const root = useRepo('pnpm-single');
    const result = runCli(['init', '--yes', '--modules=lint-fix', root]);
    expect(result.status, result.stderr).toBe(0);
    const config = readJson<{ fix: Record<string, unknown> }>(
      houseConfigPath(root),
    );
    expect('passPaths' in config.fix).toBe(false);
    expect(result.stdout).toContain('fix.passPaths');
  });
});
