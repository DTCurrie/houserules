import { runsAtRepoRoot } from '@houserules/payload/config';
import type { Action, Answers, ModuleGroup } from '@houserules/api';
import type { Ctx, Target } from '../detect.js';
import { script } from './copy-actions.js';
import { hookFragment } from '@houserules/api';
import { fixDefaultsFor } from '../render.js';
import { passPathsDefault } from '../path-taking-scripts.js';

export const id = 'lint-fix';
export const title = 'Lint/format auto-fix on Stop';
export const group: ModuleGroup = 'recommended';

export function hint(ctx: Ctx): string {
  const detected = ctx.targets.filter((t) => t.fixCommands);
  const parts = detected.map((t) => `${t.name} → ${t.fixCommands!.join('+')}`);
  const root = rootFixCommands(ctx);
  if (root.length) parts.push(`root → ${root.join('+')}`);
  return parts.length
    ? `fix scripts found: ${parts.join(', ')}`
    : 'no fix scripts detected — configure fixCommands before enabling';
}

export function defaultEnabled(ctx: Ctx): boolean {
  return (
    ctx.targets.some((t) => t.fixCommands) || rootFixCommands(ctx).length > 0
  );
}

/**
 * A Stop and SubagentStop hook that fixes lint and format on the files the turn changed and
 * surfaces only the unfixable residue. It does so only with `fix.passPaths` on and fix scripts
 * that take paths. Without the key it runs nothing, since a whole-tree fix outlasts a Stop.
 *
 * Stop is always wired. SubagentStop is wired only when `fix.onSubagentStop` is true,
 * because parallel subagents would each fix every changed package concurrently. Turning
 * the option on later takes a re-run of `update` to wire the event.
 */
export function plan(ctx: Ctx, answers: Answers): Action[] {
  const actions: Action[] = [
    script(
      id,
      'lint-format-fix.mjs',
      'Stop hook: fix the files each turn changed (needs fix.passPaths)',
    ),
  ];

  // Gate on target fixCommands, or on config.fix.commands once verified against real root
  // scripts (rootFixCommands). Never on config.fix.commands as-is: wiring off the always-
  // seeded default, unchecked, would spill package-manager errors into context every turn.
  const targets = answers?.targets ?? ctx?.targets ?? [];
  const anyFix =
    targets.some((t) => t.fixCommands?.length) ||
    rootFixCommands(ctx).length > 0;
  if (anyFix) {
    const events = ctx.claude.houseConfig?.fix?.onSubagentStop
      ? ['Stop', 'SubagentStop']
      : ['Stop'];
    for (const event of events)
      actions.push({
        kind: 'merge-settings',
        module: id,
        // 120s hook timeout replaces nothing: the script keeps its own per-spawn timeouts,
        // this bounds the whole hook well under the harness's 600s default (board issue 83).
        fragment: hookFragment(
          event,
          null,
          'lint-format-fix.mjs',
          'Running lint/format auto-fix',
          { timeout: 120 },
        ),
      });
    actions.push(...advisePassPathsOff(ctx, targets));
  } else {
    actions.push({
      kind: 'advise',
      text: 'lint-fix is enabled but no target has a detected fix command — the Stop hooks were NOT wired (they would run nonexistent lint:fix/format:fix and spill errors every turn). Add "fixCommands": ["lint:fix", …] to a target in .claude/houserules.config.json (with the matching package.json scripts), then run npx houserules update to wire them.',
      module: id,
    });
  }
  return actions;
}

/**
 * The top-level `fix.commands` a root-scoped runner block (`filterFlag: ""`) would run,
 * kept to only the ones that actually exist as a root `package.json` script.
 *
 * `config.fix.commands` is always seeded, so its mere presence proves nothing: it is only
 * trustworthy once checked against the root scripts it claims to run.
 */
function rootFixCommands(ctx: Ctx): string[] {
  const fix = ctx.claude.houseConfig?.fix;
  if (!fix?.commands?.length || !runsAtRepoRoot(fix)) return [];
  const scripts = ctx.rootPkg?.scripts ?? {};
  return fix.commands.filter((cmd) => typeof scripts[cmd] === 'string');
}

/**
 * On a new install, the next step that names the path-taking form when `init` leaves
 * `fix.passPaths` off because a fix script does not take paths. An existing install keeps its
 * config, so it gets none.
 */
function advisePassPathsOff(ctx: Ctx, targets: readonly Target[]): Action[] {
  const isNewInstall = !ctx.claude.houseConfig;
  if (!isNewInstall) return [];
  const { rejectedScripts } = passPathsDefault(
    ctx,
    targets,
    fixDefaultsFor(ctx.packageManager, ctx.isMonorepo),
  );
  if (rejectedScripts.length === 0) return [];
  const names = rejectedScripts.map((name) => `"${name}"`).join(', ');
  const verb = rejectedScripts.length === 1 ? 'does' : 'do';
  return [
    {
      kind: 'advise',
      text: `fix.passPaths stays off, so a Stop fixes nothing. ${names} ${verb} not take paths. Add scripts that take paths, such as eslint --fix and prettier --write, name them in fixCommands, and set passPaths to true in the fix block of .claude/houserules.config.json. If a named script already takes paths, list its name in fix.pathTakingCommands.`,
      module: id,
    },
  ];
}
