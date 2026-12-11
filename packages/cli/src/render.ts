import { PACKAGE_JSON, type PrepareScriptPlan } from './prepare-script.js';
import {
  CLAUDE_MD_IMPORT_BODY,
  claudeMdRegion,
  regionImportsSections,
} from './core/claude-md-region.js';
import { upsertRegion } from '@houserules/api/internal';
import { hasModule } from '@houserules/api';
import { passPathsDefault } from './path-taking-scripts.js';
import type { Ctx, PackageManagerInfo, Target } from './detect.js';
import type { Answers } from '@houserules/api';

const DEFAULT_LINTABLE = [
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'svelte',
  'md',
  'json',
  'css',
  'html',
];

const INTERESTING_SCRIPTS = [
  'dev',
  'build',
  'check',
  'typecheck',
  'lint',
  'test',
  'verify',
  'fix',
  'format',
  'change',
];

interface FixDefaults {
  runner: string;
  filterFlag: string;
  runScriptPrefix: string[];
  commands: string[];
}

export function fixDefaultsFor(
  pm: PackageManagerInfo | null | undefined,
  isMonorepo = true,
): FixDefaults {
  let defaults: FixDefaults;
  switch (pm?.name) {
    case 'pnpm':
      defaults = {
        runner: 'pnpm',
        filterFlag: '--filter',
        runScriptPrefix: ['run'],
        commands: ['lint:fix', 'format:fix'],
      };
      break;
    case 'yarn':
      defaults = {
        runner: 'yarn',
        filterFlag: 'workspace',
        runScriptPrefix: [],
        commands: ['lint:fix', 'format:fix'],
      };
      break;
    case 'bun':
      defaults = {
        runner: 'bun',
        filterFlag: '--filter',
        runScriptPrefix: ['run'],
        commands: ['lint:fix', 'format:fix'],
      };
      break;
    default:
      defaults = {
        runner: 'npm',
        filterFlag: '',
        runScriptPrefix: ['run'],
        commands: ['lint:fix', 'format:fix'],
      };
  }
  // A single-package repo has no workspace to filter into. `<pm> --filter <pkg>
  // <script>` would fail, so clear the filter and run at the root (`<pm> run <script>`).
  if (!isMonorepo) defaults.filterFlag = '';
  return defaults;
}

/**
 * The verify block, which mirrors fix on runner, filter, and prefix but differs on the
 * commands because verify is the read-only gate. Detected per-target `verifyCommands`
 * override the unified default. Only emitted when the verify-changed module is enabled.
 */
export function verifyDefaultsFor(
  pm: PackageManagerInfo | null | undefined,
  isMonorepo = true,
): FixDefaults {
  return { ...fixDefaultsFor(pm, isMonorepo), commands: ['verify'] };
}

/**
 * The `$schema` value that gives editors completion and inline validation on
 * houserules.config.json. The config lives at `.claude/houserules.config.json`, so a local path has to
 * climb out of `.claude/` first. A repo that only ever runs `npx houserules` has no local
 * copy to point at, so it gets the published URL instead of a path resolving to nothing.
 *
 * The dependency probed here is the package name, `@houserules/cli`, not the binary name.
 */
export function schemaRefFor(ctx: Ctx): string {
  const deps = {
    ...ctx.rootPkg?.dependencies,
    ...ctx.rootPkg?.devDependencies,
  };
  return '@houserules/cli' in deps
    ? '../node_modules/@houserules/cli/schema/houserules.config.schema.json'
    : 'https://github.com/DTCurrie/houserules/blob/main/schema/houserules.config.schema.json';
}

/**
 * Seeds `.claude/houserules.config.json` from detected facts. A seeded file is immediately
 * valid JSON, carrying no comments and never a raw placeholder.
 */
export function renderHouseConfig(ctx: Ctx, answers: Answers): string {
  function has(id: string) {
    return hasModule(answers.moduleIds, id);
  }
  const seededFix = fixDefaultsFor(ctx.packageManager, ctx.isMonorepo);
  const config: {
    $schema: string;
    version: number;
    packageManager: string;
    fix: FixDefaults & { onSubagentStop: boolean; passPaths?: true };
    lintableExtensions: string[];
    generatedFilePattern: string;
    guard: {
      gitCommit: boolean;
      gitPush: boolean;
      gitStash: boolean;
      gitDiscard: boolean;
      prCreate: boolean;
      custom: unknown[];
    };
    changesets: { enabled: boolean; stopCheck: boolean; baseBranch: string };
    ledger: { enabled: boolean };
    modules: string[];
    targets: (Pick<
      Target,
      'name' | 'prefix' | 'packageName' | 'pathPrefix' | 'sourcePath' | 'label'
    > & {
      fixCommands?: Target['fixCommands'];
      verifyCommands?: Target['verifyCommands'];
      changelogPath?: string;
      logPath?: string;
    })[];
    verify?: FixDefaults;
    moduleOptions?: Record<string, string[]>;
  } = {
    $schema: schemaRefFor(ctx),
    version: 2,
    packageManager: ctx.packageManager?.name ?? 'npm',
    // onSubagentStop stays false: parallel subagents would each fix every changed
    // package at once, clobbering siblings mid-edit. The parent Stop hook covers it.
    fix: {
      ...seededFix,
      onSubagentStop: false,
      ...(has('lint-fix') &&
      passPathsDefault(ctx, answers.targets, seededFix).isOn
        ? { passPaths: true as const }
        : {}),
    },
    ...(has('verify-changed')
      ? { verify: verifyDefaultsFor(ctx.packageManager, ctx.isMonorepo) }
      : {}),
    lintableExtensions: DEFAULT_LINTABLE,
    generatedFilePattern: '/(?:CHANGELOG|BACKLOG)\\.md$',
    guard: {
      gitCommit: true,
      gitPush: true,
      gitStash: true,
      gitDiscard: true,
      prCreate: true,
      custom: [],
    },
    changesets: {
      enabled: has('changesets'),
      stopCheck: has('changesets'),
      baseBranch: ctx.changesets.baseBranch ?? 'main',
    },
    ledger: { enabled: has('ledger') },
    modules: answers.moduleIds,
    ...(Object.keys(answers.moduleOptions).length
      ? { moduleOptions: answers.moduleOptions }
      : {}),
    targets: answers.targets.map((t) => {
      const target: {
        name: string;
        prefix: string;
        packageName: string;
        pathPrefix: string;
        sourcePath: string;
        label: string;
        fixCommands?: Target['fixCommands'];
        verifyCommands?: Target['verifyCommands'];
        changelogPath?: string;
        logPath?: string;
      } = {
        name: t.name,
        prefix: t.prefix,
        packageName: t.packageName,
        pathPrefix: t.pathPrefix,
        sourcePath: t.sourcePath,
        label: t.label,
      };
      if (t.fixCommands) target.fixCommands = t.fixCommands;
      if (has('verify-changed') && t.verifyCommands)
        target.verifyCommands = t.verifyCommands;
      if (has('ledger')) {
        target.changelogPath = `.claude/changelogs/${t.name}.md`;
        target.logPath = `.claude/changelogs/${t.name}.log`;
      }
      return target;
    }),
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The body the managed region carries: the one import line for CLAUDE.md, the full sections
 * for any instructions file that cannot resolve `@` imports.
 */
export function renderRegionBody(ctx: Ctx, answers: Answers): string {
  return regionImportsSections(ctx.claude.instructionsFile)
    ? CLAUDE_MD_IMPORT_BODY
    : renderClaudeAdditions(ctx, answers);
}

/** Seeds a whole instructions file (the one `ctx.claude.instructionsFile` names), markers included, for a repo that has none. */
export function renderClaudeMd(ctx: Ctx, answers: Answers): string {
  const name = ctx.rootPkg?.name ?? 'this repo';
  const lines = [
    `# ${name}`,
    '',
    '<!-- TODO: one-line description of the project. Keep this file lean. It is loaded every turn. -->',
    '<!-- For a fuller from-scratch skeleton (layout, scripts, guardrail-doc pointers, per-target',
    '     workflows), see .claude/templates/CLAUDE.md.template, a gitignored reference that',
    '     `npx houserules update` restores if absent. -->',
    '',
    '## Layout',
    '',
    ...answers.targets.map(
      (t) =>
        `- \`${t.pathPrefix || './'}\`: ${t.label}${t.packageName && t.packageName !== '.' ? ` (\`${t.packageName}\`)` : ''}`,
    ),
    '',
  ];
  const scripts = scriptLines(ctx);
  if (scripts.length) {
    lines.push('## Scripts (run from repo root)', '', ...scripts, '');
  }
  // Built with the same upsertRegion call the region action in core.ts uses, so the block
  // this seed writes is always the shape that action finds, rather than a second one.
  const { content: block } = upsertRegion(
    null,
    renderRegionBody(ctx, answers),
    claudeMdRegion,
  );
  lines.push(block.trimEnd(), '');
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}`;
}

/**
 * The houserules sections: the whole import target when the instructions file imports them,
 * otherwise the region body spliced into the instructions file.
 */
export function renderClaudeAdditions(ctx: Ctx, answers: Answers): string {
  const body = [
    '### houserules sections',
    '',
    ownershipLine(ctx),
    'Fuller templates live in `.claude/templates/`.',
    '',
    ...skillTriggersSection(answers),
    '### Conventions',
    '',
    ...userHandlesLine(ctx),
    "- **Edit from the file's current bytes.** Re-read before editing when your view of it is",
    "  second-hand (a snapshot, a lint error, another tool's output) or the user may have it open.",
    '- **Do not rewrite what is not yours to change.** When the user presents a file as their own',
    '  finished work, or has it open mid-edit, surface the problem and let them decide.',
    '- **Never print a secrets file, even redacted.** Ask the user which credentials to use, read',
    '  the value inside a script that does not print it, or list key names with a parser and never',
    '  the values.',
    '- **Watch for the missing `[houserules]` SessionStart banner.** Without it, the session started',
    '  below the repo root and the installed hooks, including the Bash guard, are not active. Tell',
    '  the user to relaunch Claude Code from the repo root.',
    '',
    '### Cost & verification discipline',
    '',
    '- Implement stage-sized work (a handful of files) in-context, with no implementation subagents.',
    '  Reserve subagents for parallel or unbounded work (wide sweeps, migrations).',
    ...subagentExceptionLine(answers, { bold: false }),
    '- Verify with static gates (tests, typecheck, lint) plus a short falsifiable acceptance checklist',
    '  for the user. No browser/screenshot verification unless explicitly asked.',
    '- Run them in order, scoped to the packages whose edits the user kept: format first, then',
    '  lint with autofix, then typecheck and test, so only real problems are left.',
    '- **"Done" means every check passed, not that the edits were made.** Report a check that failed',
    '  or never ran, with its output. The recorded evasions, and what each one means:',
    '  - "The edits are in, so it is done": done is the checks passing, with output you read. An edit',
    '    the user rejected is not in. Never check it, record it, or report it as done.',
    '  - "I know this fact from memory": a fact from training data or an earlier session is a guess',
    '    until a command confirms it. A fact this session already observed, on files unchanged since,',
    '    is evidence. Cite where you saw it instead of re-running, since a re-run costs wall time and',
    '    finds nothing new.',
    '  - "It passed earlier": a pass is stale only when a file it covers changed after it ran. A',
    '    content-hash skip on unchanged inputs is a pass. It proves nothing about a file outside the',
    "    script's declared inputs.",
    '  - "The subagent reported success": check the tree, meaning `git status` and',
    "    `git diff --name-only` against the slice's owned paths. The acceptance output in the report",
    '    is the evidence. Re-run an acceptance only when its output is missing, could be a cache skip',
    '    outside the declared inputs, or you can name the doubt.',
    '  - "The draft might be wrong": an artifact that already passed a review round is edited where',
    '    it changes, not re-verified claim by claim.',
    '  - "Let me confirm first": when the user asked for an action that is cheap to reverse and its',
    '    content is ready, take it, then check the result once. Before it, at most one check, and only',
    '    for a claim you can name a doubt about. Cheap to reverse: editing a pull request or issue',
    '    body, a local edit under version control, a re-runnable command with no effect outside the',
    '    repo. Not cheap: a push, a publish, a merge, a delete, or a message to another person. When',
    '    the action raises a permission prompt, that prompt is the confirmation, so never ask first as',
    '    well. A rejected action did not happen, so never check, verify, record, or report it as done.',
    '- Derive empirical constants by parsing the artifact itself, not screenshot-and-iterate loops.',
    '- A subagent runs a command expected to outlast the default Bash timeout with',
    '  `run_in_background: true`, ends its turn without reporting, and reports when the completion',
    '  notification re-invokes it, reading the output file it names. A foreground call blocks the',
    '  subagent until Claude Code moves it to the background anyway, so starting it there saves the',
    '  blocked minutes and lets the subagent end its turn. A command expected to finish inside the',
    '  default Bash timeout, such as a scoped test or typecheck, runs in the foreground.',
    '- Before writing a file or document the user asked for, read only what the ask names, write a',
    '  first version, then check it once.',
    '- On AskUserQuestion timeout, stop and re-ask later. Never carry tentative selections forward.',
    "- Read the repo's own docs + targeted greps before fanning out Explore/Plan agents.",
    '',
    '### Tool-use efficiency',
    '',
    '- `grep -n` to locate, then `Read` with `offset`/`limit`. Grep output is location data, not',
    '  content: never judge text against a grep listing of it.',
    '- Pipe long command output through `grep`, and batch related greps into one call.',
    "- The Bash tool's `grep` skips gitignored files when a recursive search starts at or above an",
    '  ignored directory such as .claude/plans. Root the search inside that directory, name the',
    '  files, or call `command grep`.',
    '',
  ];
  return `${body.join('\n')}`;
}

/**
 * A reviewer agent seeded for one target. User-owned, and deliberately marked DRAFT
 * because an agent with an unfilled authoritative source must not look invocable to the
 * skill router.
 */
export function renderReviewerDraft(target: Target): string {
  return `---
description: "DRAFT: fill in the authoritative source before use. Read-only reviewer for ${target.label} (${target.pathPrefix || 'repo root'})."
name: "${target.name}-reviewer"
tools: Read, Grep, Glob
model: haiku
---

You are the ${target.label} reviewer, a read-only auditor for \`${target.pathPrefix || './'}\`.

<!-- TODO(houserules): this is a DRAFT. Fill in the authoritative source below and delete
     the DRAFT marker from the description above. See the full pattern in
     .claude/templates/agents/reviewer.agent.md.template, a gitignored reference that
     \`npx houserules update\` restores if it's missing. -->

## Authoritative source

\`<path/to/source-of-truth>\`: <why it is authoritative>.

## What you do

1. Read the change under review (diff, file, or description).
2. Read the relevant sections of the authoritative source directly. Never rely on memory.
3. Quote the source verbatim, and cite file paths with line numbers.
4. Return one verdict: **OK** | **Conflict** (quote rule + conflicting code) | **Gap** (source silent).

## Constraints

- Read-only. Describe fixes precisely, and never edit.
- \`grep -n\` to locate, then \`Read\` with \`offset\` + \`limit\`. Never read large files whole.
- Aim for ≤ 8 tool calls. If no verdict by then, return open questions and stop.
`;
}

/** Default `.changeset/config.json`, seeded only when the repo has none. */
export function renderChangesetConfig(ctx: Ctx): string {
  return `${JSON.stringify(
    {
      $schema: 'https://unpkg.com/@changesets/config@3.1.4/schema.json',
      changelog: '@changesets/cli/changelog',
      commit: false,
      fixed: [],
      linked: [],
      access: 'restricted',
      baseBranch:
        ctx.git.branch && ctx.git.branch !== 'HEAD' ? ctx.git.branch : 'main',
      updateInternalDependencies: 'patch',
      ignore: [],
    },
    null,
    2,
  )}\n`;
}

/**
 * Plan lines for the root `package.json` `prepare` edit, in the style of the settings.json
 * change. `absent` and `wired` print nothing.
 */
export function renderPrepareScriptPlan(
  plan: PrepareScriptPlan | undefined,
): string[] {
  if (!plan) return [];
  switch (plan.kind) {
    case 'add':
      return [
        `± ${PACKAGE_JSON} (add a prepare script)`,
        `    + scripts.prepare: ${JSON.stringify(plan.after)} (was: none)`,
      ];
    case 'append':
      return [
        `± ${PACKAGE_JSON} (append to the prepare script)`,
        `    - scripts.prepare: ${JSON.stringify(plan.before)}`,
        `    + scripts.prepare: ${JSON.stringify(plan.after)}`,
      ];
    case 'no-dependency':
      return [
        `= ${PACKAGE_JSON}: no prepare script written, because @houserules/cli is not a dependency`,
      ];
    case 'unparseable':
      return [`! ${PACKAGE_JSON} does not parse (${plan.message}), left alone`];
    case 'absent':
    case 'wired':
      return [];
    default: {
      const unreachable: never = plan;
      return unreachable;
    }
  }
}

function scriptLines(ctx: Ctx): string[] {
  const scripts = ctx.rootPkg?.scripts ?? {};
  const run =
    ctx.packageManager?.name === 'npm'
      ? 'npm run'
      : (ctx.packageManager?.name ?? 'npm run');
  return INTERESTING_SCRIPTS.filter((s) => scripts[s]).map(
    (s) => `- \`${run} ${s}\``,
  );
}

/**
 * One resident bullet per installed skill-shipping module, imperative-shaped. What each
 * skill does and when to run it lives in that skill's `description:` frontmatter, which
 * Claude Code keeps in the system prompt every turn, so this section carries only what a
 * description cannot: the prohibitions an agent can violate without ever invoking a skill.
 */
function skillTriggersSection(answers: Answers): string[] {
  function has(id: string) {
    return hasModule(answers.moduleIds, id);
  }
  const bullets: string[] = [];
  if (has('changesets'))
    bullets.push(
      '- After a meaningful change to a package lands, meaning an edit the user kept: record a',
      '  changeset with `/changeset`, **before the commit**. Never for an edit the user rejected.',
    );
  if (has('backlog'))
    bullets.push(
      '- Discovered a real issue outside the current scope? **Do not fix it inline.** Log it with',
      '  `/backlog-add`.',
    );
  if (has('decisions'))
    bullets.push(
      '- Settled a design question the code does not explain on its own? Record it with `/decide`.',
      '  When the decision is about a change, record it after the user kept that change. Never for an',
      '  edit the user rejected.',
    );
  if (has('plans') && has('orchestrate'))
    bullets.push(
      '- Too big to hold in one plan: scaffold with `/plan-project`, then execute each phase with',
      '  `/orchestrate`.',
    );
  else if (has('plans'))
    bullets.push(
      '- For an implementation too big to hold in one plan, scaffold it with `/plan-project`.',
    );
  else if (has('orchestrate'))
    bullets.push(
      '- To implement a phase from `.claude/plans/<slug>/`, run `/orchestrate`.',
    );
  if (has('backlog') || has('decisions'))
    bullets.push(
      '- Ledger ids stay in the ledger, never in code, docs, changesets, commit messages, or issues.',
    );
  bullets.push(...(answers.contributedSkillTriggers ?? []));
  if (!bullets.length) return [];
  return ['### Skill triggers', '', ...bullets, ''];
}

// /orchestrate is the one sanctioned exception to "no implementation subagents". A
// planned phase's slices are the parallel, bounded work that clause carves out for.
function subagentExceptionLine(
  answers: Answers,
  { bold = true }: { bold?: boolean } = {},
): string[] {
  if (!hasModule(answers.moduleIds, 'orchestrate')) return [];
  const lead = bold
    ? '- **Exception, a planned phase under `/orchestrate`**:'
    : '- Exception, a planned phase under `/orchestrate`:';
  return [
    `${lead} dispatch as that skill says. Never pull a`,
    '  worker’s diff into the main context.',
  ];
}

/** The Conventions bullet naming the git actions the guard blocks. Absent config counts as on. */
function userHandlesLine(ctx: Ctx): string[] {
  const guard = ctx.claude.houseConfig?.guard;
  function isEnabled(flag: boolean | undefined): boolean {
    return flag !== false;
  }
  const commit = isEnabled(guard?.gitCommit);
  const push = isEnabled(guard?.gitPush);
  const prCreate = isEnabled(guard?.prCreate);
  if (commit && push && prCreate) {
    return [
      '- **The user always handles `git commit` / `push` / PR-create.** Describe what is ready and stop.',
    ];
  }
  const labels = [
    commit ? '`git commit`' : null,
    push ? '`git push`' : null,
    prCreate ? 'PR-create' : null,
  ].filter((label): label is string => label !== null);
  if (labels.length === 0) return [];
  return [
    `- **The user always handles ${labels.join(' / ')}.** Describe what is ready and stop.`,
  ];
}

/**
 * The sentence that says who owns what. The import target has no markers of its own, so it
 * names the instructions file's markers as the boundary. A full region names its own.
 */
function ownershipLine(ctx: Ctx): string {
  const { instructionsFile } = ctx.claude;
  return regionImportsSections(instructionsFile)
    ? `Maintained by \`npx houserules update\`, which rewrites this whole file. \`${instructionsFile}\` imports it between the houserules markers, and text outside those markers is yours and never touched.`
    : 'Maintained by `npx houserules update`. Text outside the markers is yours and never touched.';
}
