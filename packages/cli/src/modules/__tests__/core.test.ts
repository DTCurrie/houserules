import { describe, expect, it } from 'vitest';

import { makeAnswers, makeCtx, makeRegistry } from '#test/ctx-builder';
import { hookCommand } from '@houserules/api';
import type {
  Action,
  HookGroup,
  HouseConfig,
  RegionAction,
} from '@houserules/api';
import { renderClaudeAdditions } from '../../render.js';
import { upsertRegion } from '@houserules/api/internal';
import { plan } from '../core.js';
import { buildPlan, builtInModules } from '../../plan.js';

function collectHookGroups(actions: Action[], event: string): HookGroup[] {
  const groups: HookGroup[] = [];
  for (const action of actions)
    if (action.kind === 'merge-settings')
      groups.push(...(action.fragment.hooks?.[event] ?? []));
  return groups;
}

function collectHookCommands(groups: HookGroup[]): string[] {
  const commands: string[] = [];
  for (const group of groups)
    for (const hook of group.hooks) commands.push(hook.command);
  return commands;
}

function collectMatchersWiring(
  groups: HookGroup[],
  script: string,
): (string | undefined)[] {
  const matchers: (string | undefined)[] = [];
  for (const group of groups)
    if (group.hooks.some((hook) => hook.command.includes(script)))
      matchers.push(group.matcher);
  return matchers;
}

function noticeMatchers(event: 'PreToolUse' | 'UserPromptSubmit') {
  const actions = plan(makeCtx(), makeAnswers());
  return collectMatchersWiring(
    collectHookGroups(actions, event),
    'manual-mode-notice.mjs',
  );
}

function hookFor(script: string): Record<string, unknown> | undefined {
  for (const action of plan(makeCtx(), makeAnswers())) {
    if (action.kind !== 'merge-settings') continue;
    const hook = findHookByScript(action.fragment.hooks ?? {}, script);
    if (hook) return hook;
  }
  return undefined;
}

function findHookByScript(
  hooksByEvent: Record<string, Array<{ hooks: Array<{ command: string }> }>>,
  script: string,
): Record<string, unknown> | undefined {
  for (const groups of Object.values(hooksByEvent))
    for (const group of groups)
      for (const hook of group.hooks)
        if (hook.command.includes(script)) return hook;
  return undefined;
}

function ctxWithLedgerConsumer(): ReturnType<typeof makeCtx> {
  const ctx = makeCtx();
  ctx.claude.houseConfig = {
    plugins: [{ name: '@houserules/plugin-backlog', alias: 'backlog' }],
  } as unknown as HouseConfig;
  return ctx;
}

function plannedLedgerIgnore(
  ctx: ReturnType<typeof makeCtx>,
): Extract<ReturnType<typeof plan>[number], { kind: 'write' }> | undefined {
  return plan(ctx, makeAnswers()).find(
    (a): a is Extract<typeof a, { kind: 'write' }> =>
      a.kind === 'write' &&
      a.reason ===
        'the ledger directory is a local push queue. GitHub Projects is the durable record',
  );
}

function ledgerIgnoreContent(): string {
  const action = plannedLedgerIgnore(ctxWithLedgerConsumer());
  if (!action) throw new Error('no ledger .gitignore action planned');
  return action.content;
}

function plannedBlock(): RegionAction {
  const blocks = buildPlan(
    makeCtx(),
    makeAnswers({ moduleIds: ['core'] }),
    makeRegistry(builtInModules),
  ).filter(
    (a): a is RegionAction =>
      a.kind === 'region' && a.dest === '.claude/.gitignore',
  );
  expect(blocks).toHaveLength(1);
  return blocks[0]!;
}

function claudeFor(
  instructionsFile: 'CLAUDE.md' | 'AGENTS.md',
  houseConfig: HouseConfig | null = null,
) {
  const base = makeCtx();
  return makeCtx({
    claude: { ...base.claude, instructionsFile, houseConfig },
  });
}

function regionFor(actions: Action[]): RegionAction {
  const found = actions.filter(
    (a): a is RegionAction =>
      a.kind === 'region' && a.region.id === 'claude-md',
  );
  expect(found).toHaveLength(1);
  return found[0]!;
}

function targetWrites(actions: Action[]) {
  return actions.filter(
    (a) => a.kind === 'write' && a.dest === '.claude/houserules.md',
  );
}

describe('core plan, the merged Bash gate', () => {
  it('ships no separate subagent-write-gate.mjs script or hook, its checks live in guard-bash.mjs', () => {
    const actions = plan(makeCtx(), makeAnswers());

    expect(JSON.stringify(actions)).not.toContain('subagent-write-gate.mjs');
  });

  it('wires guard-bash.mjs as the single PreToolUse(Bash) hook', () => {
    const actions = plan(makeCtx(), makeAnswers());

    const bashHookCommands = collectHookCommands(
      collectHookGroups(actions, 'PreToolUse').filter(
        (group) => group.matcher === 'Bash',
      ),
    );

    expect(bashHookCommands).toHaveLength(1);
    expect(bashHookCommands[0]).toContain('guard-bash.mjs');
  });
});

describe('core plan, the mod-write guard', () => {
  it('wires guard-mods.mjs as a PreToolUse hook matching Write, Edit and MultiEdit', () => {
    const matchers = collectMatchersWiring(
      collectHookGroups(plan(makeCtx(), makeAnswers()), 'PreToolUse'),
      'guard-mods.mjs',
    );

    expect(matchers).toEqual(['Write|Edit|MultiEdit']);
  });

  it('copies guard-mods.mjs into the install', () => {
    const copied = plan(makeCtx(), makeAnswers()).filter(
      (a) => a.kind === 'copy' && a.dest.endsWith('scripts/guard-mods.mjs'),
    );

    expect(copied).toHaveLength(1);
  });
});

describe('core plan, the secrets Read guard', () => {
  it('wires guard-secrets.mjs as a PreToolUse hook matching Read', () => {
    const matchers = collectMatchersWiring(
      collectHookGroups(plan(makeCtx(), makeAnswers()), 'PreToolUse'),
      'guard-secrets.mjs',
    );

    expect(matchers).toEqual(['Read']);
  });

  it('copies guard-secrets.mjs into the install', () => {
    const copied = plan(makeCtx(), makeAnswers()).filter(
      (a) => a.kind === 'copy' && a.dest.endsWith('scripts/guard-secrets.mjs'),
    );

    expect(copied).toHaveLength(1);
  });
});

describe('core plan, the manual-mode notice', () => {
  it('wires manual-mode-notice.mjs into PreToolUse matching only Skill', () => {
    expect(noticeMatchers('PreToolUse')).toEqual(['Skill']);
  });

  it('keeps manual-mode-notice.mjs wired into UserPromptSubmit', () => {
    expect(noticeMatchers('UserPromptSubmit')).toHaveLength(1);
  });
});

describe('core plan, hook failure mode', () => {
  it('fails closed on the guard-bash hook', () => {
    expect(hookFor('guard-bash.mjs')?.onFailure).toBe('block');
  });

  it('fails closed on the guard-mods hook', () => {
    expect(hookFor('guard-mods.mjs')?.onFailure).toBe('block');
  });

  it('fails closed on the guard-secrets hook', () => {
    expect(hookFor('guard-secrets.mjs')?.onFailure).toBe('block');
  });

  it('leaves the ledger-inject hook without onFailure', () => {
    const hook = hookFor('ledger-inject.mjs');
    expect(hook).toBeDefined();
    expect('onFailure' in hook!).toBe(false);
  });
});

describe('core plan, the payload-sync hook', () => {
  it('wires payload-sync.mjs on SessionStart with the bootstrap command', () => {
    const commands = collectHookCommands(
      collectHookGroups(plan(makeCtx(), makeAnswers()), 'SessionStart'),
    );

    expect(commands).toContain(hookCommand('payload-sync.mjs', 'bootstrap'));
  });

  it('copies payload-sync.mjs into the install', () => {
    const copied = plan(makeCtx(), makeAnswers()).filter(
      (a) => a.kind === 'copy' && a.dest.endsWith('scripts/payload-sync.mjs'),
    );

    expect(copied).toHaveLength(1);
  });

  it('copies version-check.mjs without wiring a hook for it', () => {
    const actions = plan(makeCtx(), makeAnswers());
    const copied = actions.filter(
      (a) => a.kind === 'copy' && a.dest.endsWith('scripts/version-check.mjs'),
    );
    const commands = JSON.stringify(
      actions.filter((a) => a.kind === 'merge-settings'),
    );

    expect(copied).toHaveLength(1);
    expect(commands).not.toContain('version-check');
  });
});

describe('core plan, the ledger directory .gitignore', () => {
  it('is not planned when no ledger-consuming plugin is configured', () => {
    expect(plannedLedgerIgnore(makeCtx())).toBe(undefined);
  });

  it('is not planned when only non-ledger plugins are configured', () => {
    const ctx = makeCtx();
    ctx.claude.houseConfig = {
      plugins: [{ name: '@houserules/plugin-typescript', alias: 'ts' }],
    } as unknown as HouseConfig;

    expect(plannedLedgerIgnore(ctx)).toBe(undefined);
  });

  it('is planned when a ledger-consuming plugin is wired by repo-relative path', () => {
    const ctx = makeCtx();
    ctx.claude.houseConfig = {
      plugins: [{ name: 'packages/plugin-decisions', alias: 'decisions' }],
    } as unknown as HouseConfig;

    expect(plannedLedgerIgnore(ctx)?.dest).toBe('.claude/ledgers/.gitignore');
  });

  it('is planned when ledgers.dir is set explicitly, with no plugin at all', () => {
    const ctx = makeCtx();
    ctx.claude.houseConfig = {
      ledgers: { dir: 'docs/ledgers' },
    } as unknown as HouseConfig;

    expect(plannedLedgerIgnore(ctx)?.dest).toBe('docs/ledgers/.gitignore');
  });

  it('ignores everything in the directory except the .gitignore itself', () => {
    expect(ledgerIgnoreContent()).toBe(
      [
        '# This whole directory is local. GitHub Projects is the durable record, the .jsonl',
        '# ledgers here are a push queue drained by `projects-sync.mjs push`, and the .md',
        '# files are a rendered view. The .gitignore itself stays tracked so this rule',
        '# travels with a clone.',
        '*',
        '!.gitignore',
        '',
      ].join('\n'),
    );
  });

  it('negates .gitignore, so a bare `*` does not swallow the rule file on clone', () => {
    expect(ledgerIgnoreContent()).toMatch(/^!\.gitignore$/m);
  });

  it('plans no ledger .gitignore write when the configured dir escapes the repo', () => {
    const ctx = makeCtx();
    ctx.claude.houseConfig = {
      ledgers: { dir: '../outside' },
    } as unknown as HouseConfig;

    const actions = plan(ctx, makeAnswers());

    expect(
      actions.filter(
        (a) =>
          a.kind === 'write' &&
          a.reason ===
            'the ledger directory is a local push queue. GitHub Projects is the durable record',
      ),
    ).toEqual([]);
  });
});

describe('core plan, the .claude/.gitignore block over a file the user already owns', () => {
  const USER_ABOVE = '# my own ignores\n/local-notes.md\n\n';
  const USER_BELOW = '\n\n/scratch/\n!keep.me\n';

  it('keeps the user lines above and below the markers byte for byte when the block is replaced', () => {
    const block = plannedBlock();
    const staleBlock = `${block.region.start}\n/stale-entry.md\n${block.region.end}`;
    const onDisk = `${USER_ABOVE}${staleBlock}${USER_BELOW}`;

    const { content, status } = upsertRegion(onDisk, block.body, block.region);

    expect(status).toBe('replaced');
    expect(content.startsWith(USER_ABOVE)).toBe(true);
    expect(content.endsWith(USER_BELOW)).toBe(true);
    expect(content).not.toContain('/stale-entry.md');
    expect(content).toContain('/houserules.manifest.json');
    expect(content).toContain('/state/hook-runs.jsonl');
    expect(content).toContain('/state/hook-runs.1.jsonl');
    expect(content).toContain('/state/version-check.json');
  });

  it('appends the block after the user lines when the file has no markers yet', () => {
    const block = plannedBlock();
    const onDisk = '/local-notes.md\n/scratch/\n';

    const { content, status } = upsertRegion(onDisk, block.body, block.region);

    expect(status).toBe('inserted');
    expect(content.startsWith(onDisk)).toBe(true);
    expect(content).toContain(block.region.start);
  });
});

describe('core plan, the instructions-file region imports the sections', () => {
  const HOST = '# my-repo\n\nMy own notes.\n';
  const IMPORT_BODY = '@.claude/houserules.md\n';

  it('leaves CLAUDE.md byte-identical for two section sets while the target content differs', () => {
    const ctx = claudeFor('CLAUDE.md');
    const few = plan(ctx, makeAnswers({ moduleIds: ['core'] }));
    const many = plan(ctx, makeAnswers({ moduleIds: ['core', 'backlog'] }));

    const fewRegion = regionFor(few);
    const manyRegion = regionFor(many);
    expect(fewRegion.body).toBe(IMPORT_BODY);
    expect(manyRegion.body).toBe(IMPORT_BODY);
    expect(upsertRegion(HOST, fewRegion.body, fewRegion.region).content).toBe(
      upsertRegion(HOST, manyRegion.body, manyRegion.region).content,
    );

    const fewWrite = targetWrites(few);
    const manyWrite = targetWrites(many);
    expect(fewWrite).toHaveLength(1);
    expect(manyWrite).toHaveLength(1);
    expect(fewWrite[0]).toMatchObject({ kind: 'write', module: 'core' });
    expect((fewWrite[0] as { content: string }).content).not.toBe(
      (manyWrite[0] as { content: string }).content,
    );
    expect((manyWrite[0] as { content: string }).content).toContain(
      '`/backlog-add`',
    );
  });

  it('lists the target in the .claude/.gitignore block and the .prettierignore block', () => {
    const actions = buildPlan(
      makeCtx({ prettier: true }),
      makeAnswers({ moduleIds: ['core'] }),
      makeRegistry(builtInModules),
    );
    function bodyFor(dest: string) {
      return actions.find(
        (a): a is RegionAction => a.kind === 'region' && a.dest === dest,
      )?.body;
    }

    expect(bodyFor('.claude/.gitignore')?.split('\n')).toContain(
      '/houserules.md',
    );
    expect(bodyFor('.prettierignore')?.split('\n')).toContain(
      '.claude/houserules.md',
    );
  });

  it('keeps the full sections in the AGENTS.md region and writes no target', () => {
    const ctx = claudeFor('AGENTS.md');
    const actions = plan(ctx, makeAnswers({ moduleIds: ['core'] }));

    const body = regionFor(actions).body;
    expect(body).toBe(renderClaudeAdditions(ctx, makeAnswers()));
    expect(body.startsWith('### houserules sections\n')).toBe(true);
    expect(targetWrites(actions)).toHaveLength(0);
  });

  it('plans no region and no target when claudeMd.managed is false', () => {
    const ctx = claudeFor('CLAUDE.md', {
      claudeMd: { managed: false },
    } as HouseConfig);
    const actions = plan(ctx, makeAnswers());

    expect(actions.filter((a) => a.kind === 'region')).toHaveLength(0);
    expect(targetWrites(actions)).toHaveLength(0);
  });
});
