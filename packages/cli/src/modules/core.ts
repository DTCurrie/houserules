import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import {
  CLAUDE_MD_IMPORT_TARGET,
  claudeMdRegion,
  regionImportsSections,
} from '../core/claude-md-region.js';
import { ledgerConsumersPresent, ledgerDirFor } from '../core/ledger-dir.js';
import { payloadPath } from '../paths.js';
import {
  renderClaudeAdditions,
  renderClaudeMd,
  renderHouseConfig,
  renderRegionBody,
} from '../render.js';
import type {
  Action,
  Answers,
  ModuleGroup,
  ModuleRequirement,
} from '@houserules/api';
import type { Ctx } from '../detect.js';
import { lib, script, selfGitignoreAction, template } from './copy-actions.js';
import { hookFragment } from '@houserules/api';
import { HOOK_DISPATCH_SCRIPT } from '@houserules/api/internal';

export const id = 'core';
export const title = 'Core (config, Bash guard, permissions, CLAUDE.md seed)';
export const group: ModuleGroup = 'recommended';

// Modules this one's shipped prose hands off to when installed, and skips or falls back from
// when not. Read by the root `verify:module-references` check.
export const uses: ModuleRequirement[] = [
  { id: 'backlog', package: '@houserules/plugin-backlog' },
  { id: 'changesets', package: '@houserules/plugin-changesets' },
  { id: 'decisions', package: '@houserules/plugin-decisions' },
];
export const locked = true;

// Staged by their owning opt-in module rather than by core's blanket walk, so a repo
// that never enables that module does not carry its pattern.
const MODULE_OWNED_TEMPLATES: ReadonlySet<string> = new Set([
  'agents/debugger.agent.md.template',
]);

export function hint(): string {
  return 'always installed';
}

export function defaultEnabled(): boolean {
  return true;
}

/**
 * The always-installed baseline: shared libs, the Bash guard, houserules.config.json,
 * permissions, the CLAUDE.md seed or managed region, and template staging.
 */
export function plan(ctx: Ctx, answers: Answers): Action[] {
  return [
    ...libActions(),
    ...templateActions(),
    ...selfGitignoredDirActions(ctx),
    ...instructionsFileActions(ctx, answers),
    ...settingsActions(),
  ];
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

/** The shared libs and scripts every install needs, regardless of which other modules run. */
function libActions(): Action[] {
  const actions: Action[] = [];
  // Every shared lib the scripts import must be listed here. A script installed
  // without its lib fails at runtime with ERR_MODULE_NOT_FOUND, in the user's repo.
  for (const name of [
    'config.mjs',
    'backlog-id.mjs',
    'entry-ledger.mjs',
    'ledger-index.mjs',
    'workspaces.mjs',
    'proc.mjs',
    'resource-budget.mjs',
    'findings.mjs',
    'transcript-turn.mjs',
    'permission-mode.mjs',
    'checker-input.mjs',
    'finding-blocks.mjs',
    'secret-files.mjs',
  ]) {
    actions.push(lib(id, name));
  }
  actions.push(
    script(
      id,
      'guard-bash.mjs',
      'PreToolUse guard: git commit/push/stash, git checkout/restore/reset --hard/clean, gh pr create, and subagent ledger/changeset writes',
    ),
    script(
      id,
      'guard-mods.mjs',
      'PreToolUse guard: a Write/Edit/MultiEdit into a Claude Code mod directory in a mode that loads mods without asking',
    ),
    script(
      id,
      'guard-secrets.mjs',
      'PreToolUse(Read) guard: a Read of a secrets file such as .env.local',
    ),
    // guard-bash.mjs refuses a subagent's unwrapped background call only when this sits beside it.
    script(
      id,
      'run-bounded.mjs',
      'Deadline wrapper for a background command: kills its process group at the deadline, with list and reap by tag',
    ),
  );
  // Inert until a prompt actually references a logged ID. Verified on the stock CLI:
  // UserPromptSubmit exit-0 stdout is added to context, same as SessionStart. Reads any
  // houserules ledger, so it belongs to core rather than to any one ledger module.
  actions.push(
    script(
      id,
      'ledger-inject.mjs',
      'UserPromptSubmit: inject a referenced backlog or decision entry from the log',
    ),
  );
  // Prints only when the prompt is an agent's interim notice, so every other prompt is inert.
  actions.push(
    script(
      id,
      'notice-interim.mjs',
      'UserPromptSubmit: tell the turn an interim agent notice opens how to answer it',
    ),
  );
  // Prints only in manual mode, for a prompt or a Skill tool call that invokes /orchestrate or /sweep.
  actions.push(
    script(
      id,
      'manual-mode-notice.mjs',
      'UserPromptSubmit and PreToolUse Skill: warn that subagent edits each raise a permission prompt in manual mode',
    ),
  );
  actions.push(
    script(
      id,
      'payload-sync.mjs',
      'SessionStart: sync a stale or incomplete install with the installed CLI',
    ),
    script(
      id,
      'version-check.mjs',
      'spawned by payload-sync for the daily registry check, so a newer CLI is noticed',
    ),
    script(
      id,
      HOOK_DISPATCH_SCRIPT,
      'every hook event: run the hooks .claude/scripts/hook-wiring.json lists for it',
    ),
  );
  return actions;
}

/**
 * The raw reference templates staged for hand-instantiation, plus the self-gitignore that
 * keeps them out of commits. The one exclusion is the debugger template, which ships with
 * the debug-session module that references it.
 */
function templateActions(): Action[] {
  const actions: Action[] = [];
  const templatesRoot = payloadPath('templates');
  for (const file of walk(templatesRoot)) {
    const rel = relative(templatesRoot, file).replaceAll('\\', '/');
    if (MODULE_OWNED_TEMPLATES.has(rel)) continue;
    actions.push(template(id, rel));
  }
  // Reference scaffolding, not repo content. A directory-local .gitignore keeps it out of
  // commits without touching the repo's own, and stays tracked so the intent travels.
  actions.push(
    selfGitignoreAction(
      id,
      '.claude/templates/.gitignore',
      [
        '# Reference scaffolding staged by houserules, refreshed by `npx houserules update`.',
        '# The artifacts you build from these (agents, guardrail docs, CLAUDE.md) live',
        '# elsewhere and are yours to commit — these skeletons are not meant to be.',
      ],
      'templates are reference-only; self-gitignored (repo .gitignore untouched)',
    ),
  );
  return actions;
}

/**
 * The two other self-gitignored kit-owned directories: compiled hook scripts, unless the
 * repo opted into committing them, and the ledger push-queue directory.
 */
function selfGitignoredDirActions(ctx: Ctx): Action[] {
  const actions: Action[] = [];
  // Build output, refreshed by `update`, so a fresh install never commits it. Opt out
  // with houserules.config.json `scripts.commit: true`.
  if (ctx.claude.houseConfig?.scripts?.commit !== true) {
    actions.push(
      selfGitignoreAction(
        id,
        '.claude/scripts/.gitignore',
        [
          '# Compiled hook scripts, refreshed by `npx houserules update`.',
          '# Build output, not source — not meant to be committed.',
        ],
        'scripts are build output; self-gitignored (repo .gitignore untouched)',
      ),
    );
  }

  // GitHub Projects holds the durable record now. The `.jsonl` here is a local push queue
  // that `projects-sync.mjs push` drains, and `.projects.json` is the local sync enable
  // token, so nothing in this directory is committed. Owned by core rather than by either
  // ledger plugin, because both write into this one directory and two modules cannot own the
  // same dest. The repo root is refused upstream: `*` there would hide every document.
  const ledgerDir = ledgerDirFor(ctx);
  if (ledgerDir && ledgerConsumersPresent(ctx)) {
    actions.push(
      selfGitignoreAction(
        id,
        `${ledgerDir}/.gitignore`,
        [
          '# This whole directory is local. GitHub Projects is the durable record, the .jsonl',
          '# ledgers here are a push queue drained by `projects-sync.mjs push`, and the .md',
          '# files are a rendered view. The .gitignore itself stays tracked so this rule',
          '# travels with a clone.',
        ],
        'the ledger directory is a local push queue. GitHub Projects is the durable record',
      ),
    );
  }
  return actions;
}

/**
 * The `houserules.config.json` seed, and the instructions-file seed-or-region (`CLAUDE.md` or
 * `AGENTS.md`, whichever `ctx.claude.instructionsFile` resolved to): a whole-file seed for a
 * repo with neither yet, otherwise the managed region upserted into the existing one.
 */
function instructionsFileActions(ctx: Ctx, answers: Answers): Action[] {
  const actions: Action[] = [];
  actions.push({
    kind: 'seed',
    dest: '.claude/houserules.config.json',
    content: renderHouseConfig(ctx, answers),
    module: id,
    reason: 'per-repo houserules config (targets + toolchain)',
    // Resolved option selections have to survive the run that computed them, or `update`
    // re-resolves to each module's defaults and prunes whatever the real selection installed.
    managedKeys: ['moduleOptions', 'modules'],
  });

  // The seed must land BEFORE the region action below, so a brand-new repo gets the file
  // and then the managed block upserted into it in the same run.
  const instructionsFile = ctx.claude.instructionsFile;
  if (!ctx.claude.instructionsFileExists) {
    actions.push({
      kind: 'seed',
      dest: instructionsFile,
      content: renderClaudeMd(ctx, answers),
      module: id,
      reason: `${instructionsFile} seeded from detected repo facts`,
    });
    actions.push({
      kind: 'advise',
      text: `Fill the <!-- TODO --> comments in the seeded ${instructionsFile} (one-line project description).`,
      module: id,
    });
  }

  // Emitted unconditionally. computeEffects resolves a region against the content the
  // plan has already queued for that path, not just what is on disk.
  if (ctx.claude.houseConfig?.claudeMd?.managed === false) {
    actions.push({
      kind: 'advise',
      text: `${instructionsFile} region management is disabled (claudeMd.managed: false). See .claude/templates/ for houserules sections to merge by hand.`,
      module: id,
    });
  } else {
    if (regionImportsSections(instructionsFile)) {
      actions.push({
        kind: 'write',
        dest: CLAUDE_MD_IMPORT_TARGET,
        content: renderClaudeAdditions(ctx, answers),
        module: id,
        reason: `houserules sections, imported by the ${instructionsFile} region`,
      });
    }
    actions.push({
      kind: 'region',
      dest: instructionsFile,
      body: renderRegionBody(ctx, answers),
      region: claudeMdRegion,
      module: id,
      reason:
        'houserules sections, maintained in place (content outside the markers is never touched)',
    });
  }
  return actions;
}

/** The settings fragments core contributes: the Bash and mod-write guards, the prompt hooks, and payload sync. */
function settingsActions(): Action[] {
  return [
    {
      kind: 'merge-settings',
      module: id,
      fragment: {
        permissions: {
          allow: [
            'Bash(git status)',
            'Bash(git status:*)',
            'Bash(git diff:*)',
            'Bash(git log:*)',
            'Bash(git show:*)',
          ],
        },
        ...hookFragment('PreToolUse', 'Bash', 'guard-bash.mjs', undefined, {
          onFailure: 'block',
        }),
      },
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment(
        'PreToolUse',
        'Write|Edit|MultiEdit',
        'guard-mods.mjs',
        undefined,
        { onFailure: 'block' },
      ),
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment(
        'PreToolUse',
        'Read',
        'guard-secrets.mjs',
        undefined,
        { onFailure: 'block' },
      ),
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment('UserPromptSubmit', null, 'ledger-inject.mjs'),
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment('UserPromptSubmit', null, 'notice-interim.mjs'),
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment(
        'UserPromptSubmit',
        null,
        'manual-mode-notice.mjs',
      ),
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment('PreToolUse', 'Skill', 'manual-mode-notice.mjs'),
    },
    {
      kind: 'merge-settings',
      module: id,
      fragment: hookFragment(
        'SessionStart',
        null,
        'payload-sync.mjs',
        undefined,
        { fallback: 'bootstrap' },
      ),
    },
  ];
}
