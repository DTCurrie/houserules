#!/usr/bin/env node
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { Command, CommanderError } from 'commander';

import { HouseConfigError } from '@houserules/api/internal';
import type { Flags } from './cli-contract.js';
import { EXIT } from './cli-contract.js';
import { HouseError } from './house-error.js';
import { PluginResolutionError } from './plugin-registry.js';

const require = createRequire(import.meta.url);
const { version: KIT_VERSION } = require('../package.json') as {
  version: string;
};

interface GlobalOptions {
  cwd?: string;
  dryRun?: boolean;
}

interface CommandOptions {
  yes?: boolean;
  modules?: string;
  disable?: string;
  reconfigure?: string;
  moduleOption?: string[];
  fix?: boolean;
  prune?: boolean;
  force?: boolean;
  sync?: boolean;
  ejectAll?: boolean;
  nextSteps?: boolean;
  json?: boolean;
  slug?: string[];
  since?: string;
  export?: string;
  import?: string[];
  label?: string;
  undo?: boolean;
}

/** Null until a subcommand runs, which tells "no command given" apart from "exited 0". */
let exitCode: number | null = null;

/**
 * The positional `[dir]` wins over `--cwd`. Both exist because every README example
 * and the dogfood script use the positional form, while `--cwd` is what a wrapper
 * script reaches for.
 */
function targetDir(dir: string | undefined, command: Command): string {
  const globals = command.optsWithGlobals<GlobalOptions>();
  return resolve(dir ?? globals.cwd ?? process.cwd());
}

function flagsFrom(options: CommandOptions, command: Command): Flags {
  const globals = command.optsWithGlobals<GlobalOptions>();
  return {
    dryRun: globals.dryRun ?? false,
    // A non-TTY cannot answer a prompt, so it implies --yes.
    yes: (options.yes ?? false) || !process.stdout.isTTY,
    modules: options.modules ?? '',
    disable: options.disable ?? '',
    reconfigure: options.reconfigure ?? '',
    ...(options.moduleOption !== undefined && {
      moduleOption: options.moduleOption,
    }),
    fix: options.fix ?? false,
    prune: options.prune ?? false,
    force: options.force ?? false,
    ...(options.sync !== undefined && { sync: options.sync }),
    ...(options.ejectAll !== undefined && { ejectAll: options.ejectAll }),
    nextSteps: options.nextSteps ?? false,
    json: options.json ?? false,
    ...(options.slug !== undefined && { slug: options.slug }),
    ...(options.since !== undefined && { since: options.since }),
    ...(options.export !== undefined && { export: options.export }),
    ...(options.import !== undefined && { import: options.import }),
    ...(options.label !== undefined && { label: options.label }),
    kitVersion: KIT_VERSION,
  };
}

const program = new Command()
  .name('houserules')
  .description('portable context-discipline for Claude Code')
  .version(KIT_VERSION, '-v, --version')
  .option('--cwd <dir>', 'target repo root (default: current directory)')
  .option('--dry-run', 'show what would change without writing')
  .showHelpAfterError()
  .exitOverride();

program
  .command('init')
  .description(
    'detect the repo, choose modules, and install houserules into .claude/',
  )
  .argument('[dir]', 'target repo root (default: current directory)')
  .option('--yes', 'accept all defaults. No prompts (implied when not a TTY)')
  .option(
    '--modules <list>',
    'adjust the default selection, e.g. ledger,output-prose,-rename ("-" removes)',
  )
  .option(
    '--module-option <id=values>',
    'set a module option, e.g. testing=typescript,javascript (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .action(
    async (
      dir: string | undefined,
      options: CommandOptions,
      command: Command,
    ) => {
      const { init } = await import('./commands/init.js');
      exitCode = await init(
        targetDir(dir, command),
        flagsFrom(options, command),
      );
    },
  );

program
  .command('modules')
  .description('list installed vs available modules. Enable or disable them')
  .argument('[dir]', 'target repo root (default: current directory)')
  .option('--yes', 'accept all defaults. No prompts (implied when not a TTY)')
  .option('--modules <list>', 'enable these module ids headlessly')
  .option(
    '--disable <list>',
    'withdraw these module ids (prunes their files, unwires their settings)',
  )
  .option(
    '--reconfigure <list>',
    'revisit these installed module ids’ options (with --yes, pass --module-option)',
  )
  .option(
    '--module-option <id=values>',
    'set a module option, e.g. testing=typescript,javascript (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option(
    '--force',
    'when disabling, also remove files you have edited locally',
  )
  .action(
    async (
      dir: string | undefined,
      options: CommandOptions,
      command: Command,
    ) => {
      const { modules } = await import('./commands/modules.js');
      exitCode = await modules(
        targetDir(dir, command),
        flagsFrom(options, command),
      );
    },
  );

program
  .command('update')
  .description(
    'refresh kit-owned files to houserules version, keeping your edits',
  )
  .argument('[dir]', 'target repo root (default: current directory)')
  .option('--force', 'overwrite houserules files that have local edits')
  .option(
    '--sync',
    'unattended run for hooks and prepare: no prompts, no git index writes, one line, exit 0',
  )
  .option(
    '--eject-all',
    'while migrating a committed payload, keep every edited file as yours by ejecting it',
  )
  .option(
    '--next-steps',
    'print the full post-install to-do list (summarized by default)',
  )
  .action(
    async (
      dir: string | undefined,
      options: CommandOptions,
      command: Command,
    ) => {
      const { update } = await import('./commands/update.js');
      exitCode = await update(targetDir(dir, command), {
        ...flagsFrom(options, command),
        // The payload migration asks its questions only with a terminal on both ends.
        yes: !process.stdout.isTTY || !process.stdin.isTTY,
      });
    },
  );

program
  .command('eject')
  .description(
    'take ownership of an installed file so you can edit and commit it, or hand it back with --undo',
  )
  .argument(
    '[paths...]',
    'installed files, relative to the repo root. A directory or no path opens a picker',
  )
  .option(
    '--undo',
    'hand the files back: ignored and refreshed by update again',
  )
  .option('--yes', 'never prompt: refuse and list the files instead')
  .action(
    async (paths: string[], options: CommandOptions, command: Command) => {
      const { eject } = await import('./commands/eject.js');
      exitCode = await eject(
        targetDir(undefined, command),
        paths,
        {
          shouldUndo: options.undo ?? false,
          // A missing terminal on either end cannot answer the picker.
          yes:
            (options.yes ?? false) ||
            !process.stdout.isTTY ||
            !process.stdin.isTTY,
          dryRun: command.optsWithGlobals<GlobalOptions>().dryRun ?? false,
        },
        KIT_VERSION,
      );
    },
  );

program
  .command('doctor')
  .description(
    'validate the installation. Exits 1 on drift, 2 on an invalid houserules.config.json',
  )
  .argument('[dir]', 'target repo root (default: current directory)')
  .option('--json', 'machine-readable report on stdout')
  .option('--fix', 'reconcile the drift found (your edits are kept)')
  .option('--prune', 'with --fix, also delete orphaned houserules files')
  .option('--force', 'with --fix, also overwrite files you have edited')
  .action(
    async (
      dir: string | undefined,
      options: CommandOptions,
      command: Command,
    ) => {
      if (options.prune && !options.fix) {
        command.error('error: --prune requires --fix');
      }
      if (options.force && !options.fix) {
        command.error('error: --force requires --fix');
      }
      const { doctor } = await import('./commands/doctor.js');
      exitCode = await doctor(
        targetDir(dir, command),
        flagsFrom(options, command),
      );
    },
  );

program
  .command('probe')
  .description(
    'load a plugin package through the real resolver and report what it contributes',
  )
  .argument('<path>', 'path to the plugin package, relative to the cwd')
  .option('--alias <name>', 'namespace to register the plugin under', 'probe')
  .action(async (path: string, options: { alias: string }) => {
    const { probe } = await import('./commands/probe.js');
    exitCode = await probe(resolve(path), options.alias);
  });

program
  .command('report')
  .description("transcript telemetry for this repo's sessions (read-only)")
  .argument('[dir]', 'target repo root (default: current directory)')
  .option('--json', 'machine-readable report on stdout')
  .option(
    '--slug <dir>',
    'merge another ~/.claude/projects transcript dir into the corpus (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option(
    '--since <YYYY-MM-DD>',
    'only sessions that started on or after this day',
  )
  .option('--export <file>', 'write a redacted report document to this file')
  .option(
    '--label <name>',
    'name for this corpus in an export (default: local)',
  )
  .option(
    '--import <file>',
    'render an exported report instead of reading transcripts, two or more compare (repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .action(
    async (
      dir: string | undefined,
      options: CommandOptions,
      command: Command,
    ) => {
      const { report } = await import('./commands/report.js');
      exitCode = await report(
        targetDir(dir, command),
        flagsFrom(options, command),
      );
    },
  );

program.addHelpText(
  'after',
  `
Exit codes:
  0  success (doctor: no problems)
  1  error, or doctor found a problem
  2  .claude/houserules.config.json does not satisfy the schema

Details: https://github.com/DTCurrie/houserules#readme`,
);

/**
 * Ends the process with `code` once stdout and stderr have flushed. A pipe is asynchronous
 * on some platforms, so `process.exit` straight after a large write drops what is still
 * queued. Setting `exitCode` and letting the loop end keeps every byte.
 */
const EXIT_FORCE_TIMEOUT_MS = 10_000;

function finish(code: number): void {
  process.exitCode = code;
  // A handle a command left open must not hold the process after its output is out.
  setTimeout(() => process.exit(code), EXIT_FORCE_TIMEOUT_MS).unref();
  process.stdout.write('', () => {
    process.stderr.write('', () => process.exit(code));
  });
}

try {
  await program.parseAsync();
  if (exitCode === null) {
    // Usage output belongs on stderr so CI logs do not mix help text into real
    // output. Only an explicit --help goes to stdout, which commander handles.
    program.outputHelp({ error: true });
    finish(EXIT.error);
  } else {
    finish(exitCode);
  }
} catch (error) {
  if (error instanceof CommanderError) {
    // --help and --version report success. Parse failures already wrote to stderr.
    finish(error.exitCode === 0 ? EXIT.ok : EXIT.error);
  } else if (error instanceof HouseConfigError) {
    console.error(error.message);
    finish(EXIT.badConfig);
  } else if (error instanceof PluginResolutionError) {
    console.error(`plugin "${error.pluginName}": ${error.message}`);
    finish(EXIT.error);
  } else if (error instanceof HouseError) {
    console.error(error.message);
    finish(EXIT.error);
  } else {
    console.error(
      error instanceof Error ? (error.stack ?? error.message) : String(error),
    );
    finish(EXIT.error);
  }
}
