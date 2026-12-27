import { z } from 'zod';
import type { Simplify } from 'type-fest';

/** A package-manager invocation block: how to run a script in one package. */
/**
 * The two files Claude Code reads project instructions from. CLAUDE.md wins when both exist,
 * unless the user's `claude-md-and-agents-md` setting loads both.
 */
export const INSTRUCTIONS_FILES = ['CLAUDE.md', 'AGENTS.md'] as const;
export type InstructionsFile = (typeof INSTRUCTIONS_FILES)[number];

const runnerBlock = z.strictObject({
  runner: z.string().min(1).describe('Package manager binary, e.g. "pnpm".'),
  filterFlag: z
    .string()
    .describe(
      'Workspace filter flag, e.g. "--filter". Empty for a single-package repo.',
    ),
  runScriptPrefix: z
    .array(z.string())
    .describe('Argv between the runner and the script name, e.g. ["run"].'),
  commands: z
    .array(z.string())
    .describe('package.json scripts to run, in order.'),
});

const targetSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .describe('Kebab short name; used in generated filenames.'),
  prefix: z
    .string()
    .min(1)
    .describe('Uppercase backlog-id prefix, e.g. "CORE".'),
  packageName: z
    .string()
    .describe('package.json name, or "." for a rootless repo.'),
  pathPrefix: z
    .string()
    .describe(
      'Repo-relative dir with a trailing slash; "" for a single-package repo.',
    ),
  sourcePath: z.string().describe("Where this target's source lives."),
  label: z.string().describe('Human label, e.g. "Core".'),
  fixCommands: z
    .array(z.string())
    .nullable()
    .optional()
    .describe('Per-target override of fix.commands. Real repos diverge.'),
  verifyCommands: z
    .array(z.string())
    .nullable()
    .optional()
    .describe('Per-target override of verify.commands.'),
  changelogPath: z.string().optional().describe('Ledger module only.'),
  logPath: z.string().optional().describe('Ledger module only.'),
  regen: z
    .strictObject({
      sourceGlob: z.string(),
      command: z.string(),
    })
    .optional()
    .describe(
      'Regen module: re-run `command` when a file matching `sourceGlob` is edited.',
    ),
});
export type HouseConfigTarget = Simplify<z.infer<typeof targetSchema>>;

/**
 * One plugin houserules loads. `config` is the deliberate hole in an otherwise strict schema:
 * houserules validates that a plugin was declared correctly and never looks inside what that
 * plugin was configured with. Each plugin validates its own slice, because only it knows the
 * shape, and a plugin that silently accepts a typo'd key is a plugin whose config does nothing.
 */
const pluginEntrySchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .describe(
      'npm package name, or a repo-relative path to a directory holding a package.json.',
    ),
  alias: z
    .string()
    .min(1)
    .regex(
      /^[a-z0-9][a-z0-9-]*$/,
      'must be lowercase letters, digits, and dashes, starting with a letter or digit',
    )
    .describe(
      'Id namespace for this plugin\'s modules. A module `prose-voice` under alias `voice` is selected as "voice/prose-voice".',
    ),
  config: z
    .unknown()
    .optional()
    .describe(
      'Passed to the plugin verbatim. houserules never reads inside it.',
    ),
});

/**
 * The strict validator for `.claude/houserules.config.json`. An unknown key is a typo the user
 * wants told about, which is the whole reason this schema exists.
 *
 * Defaults deliberately live in the payload (`GUARD_DEFAULTS`, `READ_GUARD_DEFAULTS` in
 * `scripts/lib/config.mjs`), not here. This schema answers "is this valid", not
 * "what does it mean when absent". Duplicating the defaults would let the CLI reader and
 * the payload reader drift, and the hooks are the ones that have to cope with absence.
 */
const HouseConfigSchema = z.strictObject({
  // Documentation keys the shipped example carries. Declared so a strict parse
  // does not reject the very file we tell people to copy.
  _help: z.string().optional(),
  _notes: z.record(z.string(), z.string()).optional(),

  $schema: z.string().optional(),
  version: z.literal(2).describe('Config schema version.'),
  packageManager: z.string().min(1),

  fix: runnerBlock
    .extend({
      onSubagentStop: z
        .boolean()
        .optional()
        .describe(
          'Run the fixer when a SUBAGENT stops. Off by default: parallel workers would each fix every package at once.',
        ),
      // Read by lint-format-fix.mts. Like verify.baseBranch, this is a key the
      // scripts genuinely consume, so a strictObject that omitted it would reject a
      // working config.
      commandExtensions: z
        .record(z.string(), z.array(z.string()))
        .optional()
        .describe(
          'Per-fix-command file extensions, e.g. {"lint:fix": ["ts","tsx"]}. Narrows which changed files trigger which fixer.',
        ),
      // Read by lint-format-fix.mts. Off by default, because a script such as
      // `eslint . --fix` widens or errors on trailing paths.
      passPaths: z
        .boolean()
        .optional()
        .describe(
          'Run each fix command at Stop on only the paths the turn changed, appended after `--` and filtered by commandExtensions. Package-relative per target, root-relative for a root command. Off by default, and the Stop hook then runs nothing, since a whole-tree fix outlasts a Stop. `init` turns it on for a new install when every detected fix script takes paths. Turn it on only with fix scripts that take paths: a script such as `eslint . --fix` widens or errors on trailing paths.',
        ),
      // Read by `init` and `doctor`, whose built-in check knows only bare eslint and
      // prettier commands.
      pathTakingCommands: z
        .array(z.string().min(1))
        .optional()
        .describe(
          "Names of fix scripts, from `commands` or a target's `fixCommands`, that take file paths after `--`. `doctor` and `init` accept each as taking paths whatever its script text is. Name a script here when it takes paths and is not a bare `eslint` or `prettier` command.",
        ),
    })
    .optional(),
  verify: runnerBlock
    .extend({
      // verify-changed.mts reads this key, so a strictObject omitting it would reject a
      // documented, working config.
      baseBranch: z
        .string()
        .optional()
        .describe(
          'Branch the changed-file diff is taken against. Defaults to changesets.baseBranch, then "main".',
        ),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Wall-clock cap in milliseconds, applied to each verify command separately. Unset means no cap. A command over the cap is reported as "FAIL (<step>, timed out after <n>s)".',
        ),
      relatedCommand: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Trial. A file-level test command template, e.g. "exec vitest related --run {files}". With --paths, it replaces the "test" step of each changed package and runs through the runner and filter flag, with {files} expanded to the selected paths relative to the package (appended when absent). Unset keeps --paths package-level.',
        ),
      concurrent: z
        .boolean()
        .optional()
        .describe(
          'Whether `--run` starts the jobs of packages with no dependency edge between them together, within the resource budget. Unset or true runs them together, and a dependent still waits for the package it depends on. False runs every job one at a time in scope order.',
        ),
      rootCommands: z
        .array(z.string().min(1))
        .optional()
        .describe(
          'Workspace-root package.json scripts, e.g. ["verify"], run at the repo root with no filter flag whenever a monorepo verify scope is non-empty, after every package job. Holds repo-wide checks, such as an unused-export scan, that a package-scoped run never reaches. Unset runs none.',
        ),
    })
    .optional()
    .describe('Only present when the verify-changed module is enabled.'),

  lintableExtensions: z.array(z.string()).optional(),
  generatedFilePattern: z
    .string()
    .optional()
    .describe('Regex source; files matching it are never auto-fixed.'),

  guard: z
    .strictObject({
      gitCommit: z.boolean().optional(),
      gitPush: z.boolean().optional(),
      gitStash: z.boolean().optional(),
      gitDiscard: z.boolean().optional(),
      prCreate: z.boolean().optional(),
      zshGlob: z
        .enum(['rewrite', 'block', 'off'])
        .optional()
        .describe(
          'How the Bash guard handles an unquoted `--flag=GLOB` word under zsh, which drops the command with `no matches found`. `rewrite` quotes the word in a top-level segment and refuses it in a nested one, `block` refuses it, `off` allows it. Defaults to `rewrite`.',
        ),
      secretFiles: z
        .strictObject({
          mode: z.enum(['block', 'off']).optional(),
          patterns: z.array(z.string()).optional(),
        })
        .optional()
        .describe(
          'How the Bash and Read guards handle a secrets file, such as `.env.local` or `server.pem`. `block` refuses a command that prints one and a `Read` of one, `off` allows both. Defaults to `block`. `patterns` holds basename globs added to the defaults: `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `credentials*.json`, `*.p12`. `.env.example`, `.env.sample`, and `.env.template` are exempt.',
        ),
      custom: z
        .array(z.strictObject({ pattern: z.string(), message: z.string() }))
        .optional(),
    })
    .optional(),

  changesets: z
    .strictObject({
      enabled: z.boolean().optional(),
      stopCheck: z.boolean().optional(),
      baseBranch: z.string().optional(),
      gateIgnore: z
        .array(z.string())
        .optional()
        .describe(
          'Globs of repo-relative paths the Stop-hook changeset gate never counts as a touched package, for edits that ship nothing.',
        ),
    })
    .optional(),

  ledger: z.strictObject({ enabled: z.boolean().optional() }).optional(),

  decisions: z.strictObject({ enabled: z.boolean().optional() }).optional(),

  projects: z
    .strictObject({
      autoSync: z
        .boolean()
        .optional()
        .describe(
          'Set false to forbid ledger syncing repo-wide. True only permits it: a push still needs a local .claude/ledgers/.projects.json, which only `bootstrap` writes, and maintain or admin on the repository.',
        ),
    })
    .optional()
    .describe(
      "Read at runtime by the projects plugin's scripts. Top level rather than inside its `plugins[].config` entry, because a payload script does not know the alias its own plugin was declared under, so it cannot find that entry.",
    ),

  design: z
    .strictObject({
      themeEntry: z
        .string()
        .optional()
        .describe(
          'Repo-root-relative path to the stylesheet Tailwind compiles, for a repo where more than one imports it. Read at runtime by design.mjs, which otherwise tries every stylesheet that imports Tailwind in walk order. A configured entry that fails to compile is an error naming this key, with no fallback.',
        ),
    })
    .optional()
    .describe(
      "Read at runtime by the design plugin's scripts. Top level rather than inside its `plugins[].config` entry, for the same reason as `projects`: a payload script cannot find the entry its own plugin was declared under.",
    ),

  orchestrate: z
    .strictObject({
      workerTools: z
        .array(z.string())
        .optional()
        .describe(
          'Extra tools appended to the `tools:` line of task-worker and every installed variant by `houserules update`. Each entry is a full callable name, `mcp__<server>__<tool>` such as "mcp__svelte__svelte-autofixer", or a server pattern, `mcp__<server>` or `mcp__<server>__*` (Claude Code 2.1.299+), for an MCP tool a repo rule requires.',
        ),
      orchestratorTools: z
        .array(z.string())
        .optional()
        .describe(
          'Extra tools appended to the `tools:` line of phase-orchestrator by `houserules update`, in the same entry forms as `workerTools`. A phase whose steps need a tool that line lacks cannot run one layer down, so /orchestrate runs it at the main conversation after the nested phases return.',
        ),
      maxWorkers: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'The most task-workers one /orchestrate wave dispatches at once. Read at runtime by `wave-ceiling.mjs`, which otherwise derives the ceiling from the machine: half the CPU count, at least 2, halved again when the one-minute load is at or above the CPU count. Set it higher than the CPU count and it still wins, since it is an explicit override.',
        ),
      fileLevelAcceptance: z
        .boolean()
        .optional()
        .describe(
          'Whether a task-worker iterates against `verify.relatedCommand`, the file-level test command, when that key is set. Unset or true uses it in worker loops only. False keeps every worker acceptance package-level.',
        ),
      backgroundTimeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Wall-clock deadline in milliseconds for a background command run through `run-bounded.mjs` when the call passes no `--timeout-ms`. Unset means 900000, 15 minutes. Past it the command\'s process group is killed and the run reports "timed out after <n>s".',
        ),
    })
    .optional()
    .describe(
      'Read at plan time by the orchestrate module, and at runtime by `wave-ceiling.mjs`. Top level like `projects`, since the module is built in and has no `plugins[].config` entry.',
    ),

  ledgers: z
    .strictObject({
      dir: z
        .string()
        .optional()
        .describe(
          'Where the backlog and decision ledgers live, relative to the repo root. Holds the `.jsonl` logs and the markdown rendered from them. The whole directory is gitignored. Defaults to `.claude/ledgers`. One directory per repo: a monorepo distinguishes areas by filename, such as `studio.BACKLOG.md`, not by nesting.',
        ),
    })
    .optional(),

  claudeMd: z
    .strictObject({
      managed: z
        .boolean()
        .optional()
        .describe(
          'Let houserules maintain its marked block in the instructions file (CLAUDE.md, or AGENTS.md). Set false to opt out; houserules then never touches the file.',
        ),
    })
    .optional(),

  instructionsFile: z
    .enum(INSTRUCTIONS_FILES)
    .optional()
    .describe(
      'Which file carries the houserules block. Unset, houserules honors the file the repo already has: CLAUDE.md when present, else AGENTS.md when present, else it seeds CLAUDE.md. Set it to force one. Claude Code reads AGENTS.md on its own only when no CLAUDE.md, .claude/CLAUDE.md, or CLAUDE.local.md exists in the working directory or above it.',
    ),

  readGuard: z
    .strictObject({
      enabled: z.boolean().optional(),
      maxBytes: z.number().int().positive().optional(),
      denyGlobs: z.array(z.string()).optional(),
    })
    .optional(),

  scripts: z
    .strictObject({
      commit: z
        .boolean()
        .optional()
        .describe(
          'Keep .claude/scripts/ committed instead of gitignored. Off by default: the scripts are build output, refreshed by `npx houserules update`.',
        ),
    })
    .optional(),

  payload: z
    .strictObject({
      commit: z
        .boolean()
        .optional()
        .describe(
          'Keep the installed payload (skills, rules, agents, reference, output styles, and the manifest) committed instead of listed in .claude/.gitignore. Off by default: the payload is rebuilt from this config by `npx houserules update`.',
        ),
    })
    .optional(),

  versionCheck: z
    .boolean()
    .optional()
    .describe(
      'Check the npm registry once a day for a newer @houserules/cli or @houserules plugin, and print one line at session start when one exists. On by default. The request carries only the package name. Also off when NO_UPDATE_NOTIFIER is set, NODE_ENV is test, or CI is detected.',
    ),

  ejected: z
    .array(z.string())
    .optional()
    .describe(
      'Installed files you took ownership of with `npx houserules eject`, as repo-relative paths such as `.claude/skills/tidy/SKILL.md`. Each is left out of the .claude/.gitignore block so it can be committed, and `update` never overwrites a local edit to it. Written by `eject`.',
    ),

  rules: z
    .record(
      z.string(),
      z.strictObject({
        paths: z
          .array(z.string())
          .optional()
          .describe(
            "The globs written to the rule's `paths:` frontmatter in place of the shipped ones, so the rule file itself can stay ignored.",
          ),
      }),
    )
    .optional()
    .describe(
      'Per-rule settings, keyed by rule id: the file name under .claude/rules/ without `.md`.',
    ),

  modules: z
    .array(z.string())
    .optional()
    .describe(
      'The enabled module ids, as the manifest records them. Tracked here so a clone with no manifest can rebuild the install. Written by `init` and `modules`.',
    ),

  plugins: z
    .array(pluginEntrySchema)
    .optional()
    .describe('Plugins contributing extra modules, resolved in this order.'),

  moduleOptions: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .describe(
      'Per-module option selections, keyed by module id. Persisted so update and doctor never have to ask again.',
    ),

  targets: z
    .array(targetSchema)
    .describe('The packages/areas houserules tracks.'),
});

/** The validated shape of `.claude/houserules.config.json`. */
export type HouseConfig = Simplify<z.infer<typeof HouseConfigSchema>>;

/** Sections whose unknown keys are not "fields": the message names what they hold. */
const UNKNOWN_KEY_NOUNS: Record<string, string> = {
  guard: 'guard switch',
  changesets: 'changesets setting',
  readGuard: 'read-guard setting',
  scripts: 'scripts setting',
  payload: 'payload setting',
};

/**
 * The published JSON Schema, which powers editor IntelliSense via `$schema`.
 * `io: "input"` so optional-with-default fields stay optional. That is what a
 * hand-written config looks like.
 */
export function buildJsonSchema(): Record<string, unknown> {
  const { $schema, ...body } = z.toJSONSchema(HouseConfigSchema, {
    io: 'input',
  });
  return {
    $schema,
    $id: 'https://github.com/DTCurrie/houserules/blob/main/schema/houserules.config.schema.json',
    title: 'houserules config',
    description:
      'Per-repo configuration for houserules (.claude/houserules.config.json).',
    ...body,
  };
}

export class HouseConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[], cause?: unknown) {
    super(
      `Invalid .claude/houserules.config.json:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
      cause === undefined ? undefined : { cause },
    );
    this.name = 'HouseConfigError';
    this.problems = problems;
  }
}

/** @throws HouseConfigError with one entry per problem. */
export function parseHouseConfig(raw: string): HouseConfig {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new HouseConfigError(
      [`not valid JSON: ${(error as Error).message}`],
      error,
    );
  }
  const result = HouseConfigSchema.safeParse(data, {
    // Only the callback sees `input`, so a missing field can be told apart from a
    // wrong-typed one here but not from the issue list afterward.
    error: (issue) =>
      issue.code === 'invalid_type' && issue.input === undefined
        ? 'is required'
        : undefined,
  });
  if (!result.success) throw new HouseConfigError(problemsFrom(result.error));
  return result.data;
}

/** Validation that never throws. For doctor, which reports rather than aborts. */
export function validateHouseConfig(raw: string): string[] {
  try {
    parseHouseConfig(raw);
    return [];
  } catch (error) {
    if (error instanceof HouseConfigError) return error.problems;
    throw error;
  }
}

function problemsFrom(error: z.ZodError): string[] {
  return error.issues.flatMap((issue) => {
    const path = issue.path.join('.');
    if (issue.code === 'unrecognized_keys') {
      const noun = UNKNOWN_KEY_NOUNS[path] ?? 'field';
      const prefix = path === '' ? '' : `${path}.`;
      const problems: string[] = [];
      for (const key of issue.keys) {
        problems.push(`${prefix}${key} is not a known ${noun}`);
      }
      return problems;
    }
    return [path === '' ? issue.message : `${path} ${issue.message}`];
  });
}
