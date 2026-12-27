import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { useInstalledRepo, useRepo } from '#test/repo';
import { runCli } from '#test/run';
import {
  allHookCommands,
  hookWiringOf,
  settingsOf,
} from '#test/installed-tree';
import { check } from '../tool-output-trim.js';
import type { Ctx } from '../../detect.js';

const SCRIPT = '.claude/scripts/tool-output-trim.mjs';

function ctxWithSettings(settings: unknown, root = '/repo'): Ctx {
  return { root, claude: { settings } } as unknown as Ctx;
}

function buildDispatcherSettings(event: string): unknown {
  return {
    hooks: {
      [event]: [
        {
          hooks: [
            {
              type: 'command',
              command: 'node .claude/scripts/hook-dispatch.mjs',
            },
          ],
        },
      ],
    },
  };
}

function buildRepoWithWiring(event: string): string {
  const root = useRepo('pnpm-single');
  mkdirSync(join(root, '.claude', 'scripts'), { recursive: true });
  writeFileSync(
    join(root, '.claude', 'scripts', 'hook-wiring.json'),
    JSON.stringify({
      version: 1,
      events: {
        [event]: [{ script: 'tool-output-trim.mjs', matcher: 'Bash|Read' }],
      },
    }),
  );
  return root;
}

describe('tool-output-trim module', () => {
  it('installs the script, a Bash|Read PostToolUse hook, and the script permission', () => {
    const root = useInstalledRepo('pnpm-monorepo', {
      modules: 'tool-output-trim',
    });

    const entry = hookWiringOf(root).events['PostToolUse']?.find(
      (e) => e.script === 'tool-output-trim.mjs',
    );
    expect(existsSync(join(root, SCRIPT))).toBe(true);
    expect(entry?.matcher).toBe('Bash|Read');
    expect(settingsOf(root).permissions?.allow).toContain(
      'Bash(node .claude/scripts/tool-output-trim.mjs:*)',
    );
  });

  it('passes doctor with the module installed', () => {
    const root = useInstalledRepo('pnpm-monorepo', {
      modules: 'tool-output-trim',
    });

    const result = runCli(['doctor', root]);

    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  it('installs no trim hook or script without the module', () => {
    const root = useInstalledRepo('pnpm-monorepo');

    expect(existsSync(join(root, SCRIPT))).toBe(false);
    expect(allHookCommands(root).join('\n')).not.toContain('tool-output-trim');
  });
});

describe('tool-output-trim check', () => {
  it('warns when settings has no PostToolUse entry for the script', () => {
    const result = check(ctxWithSettings({ hooks: {} }));

    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.level).toBe('WARN');
    expect(result.findings[0]!.msg).toContain('tool-output-trim.mjs');
  });

  it('reports nothing when the hook is wired', () => {
    const settings = {
      hooks: {
        PostToolUse: [
          {
            matcher: 'Bash|Read',
            hooks: [{ type: 'command', command: 'node tool-output-trim.mjs' }],
          },
        ],
      },
    };

    expect(check(ctxWithSettings(settings)).findings).toEqual([]);
  });

  it('reports nothing when the dispatcher runs the script under PostToolUse', () => {
    const root = buildRepoWithWiring('PostToolUse');

    const result = check(
      ctxWithSettings(buildDispatcherSettings('PostToolUse'), root),
    );

    expect(result.findings).toEqual([]);
  });

  it('warns when the wiring file has the script only under another event', () => {
    const root = buildRepoWithWiring('PreToolUse');

    const result = check(
      ctxWithSettings(buildDispatcherSettings('PostToolUse'), root),
    );

    expect(result.findings).toEqual([
      {
        level: 'WARN',
        msg: 'tool-output-trim is installed but no PostToolUse hook runs tool-output-trim.mjs, either in .claude/settings.json or through .claude/scripts/hook-wiring.json — run npx houserules update to restore it',
      },
    ]);
  });

  it('warns when settings has no dispatcher entry for PostToolUse', () => {
    const root = buildRepoWithWiring('PostToolUse');

    const result = check(
      ctxWithSettings(buildDispatcherSettings('PreToolUse'), root),
    );

    expect(result.findings).toHaveLength(1);
  });

  it('warns when neither settings nor a wiring file wires the script', () => {
    const root = useRepo('pnpm-single');

    const result = check(
      ctxWithSettings(buildDispatcherSettings('PostToolUse'), root),
    );

    expect(result.findings).toHaveLength(1);
  });
});
