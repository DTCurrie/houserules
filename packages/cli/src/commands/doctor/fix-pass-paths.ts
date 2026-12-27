import type { RunnerBlock } from '@houserules/payload/config';
import { resolveTargetCommands } from '@houserules/payload/config';
import type { CheckResult, Finding } from '@houserules/api';

import type { Ctx } from '../../detect.js';
import { installedModuleIds } from '../../installed-modules.js';
import { passPathsDefault } from '../../path-taking-scripts.js';
import { hasModule } from '@houserules/api';

const DECLARE_REMEDY =
  'If a named script already takes paths, list its name in `fix.pathTakingCommands`.';

const PATH_TAKING_SCRIPTS =
  '`"lint:fix:paths": "eslint --fix"` and `"format:fix:paths": "prettier --write"`';

/**
 * Reports `fix.passPaths` against the fix scripts the Stop hook would run. A Stop with the key
 * off fixes nothing. The key on with a script that targets `.` fixes the whole tree. Both
 * judgments come from `passPathsDefault`, so `init` and `doctor` share one definition of a
 * script that takes paths. A WARN, not an ERROR, since a Stop that fixes nothing is not a
 * broken install.
 */
export function checkFixPassPaths(ctx: Ctx): CheckResult {
  const findings: Finding[] = [];
  const config = ctx.claude.houseConfig;
  const installed = installedModuleIds(config, ctx.claude.manifest) ?? [];
  if (!config || !hasModule(installed, 'lint-fix'))
    return { findings, readouts: [] };

  const fix: RunnerBlock = config.fix ?? {};
  const targets = (config.targets ?? [])
    .filter(
      (target) =>
        target.packageName !== undefined && target.pathPrefix !== undefined,
    )
    .map((target) => ({
      pathPrefix: target.pathPrefix,
      fixCommands: resolveTargetCommands(target.fixCommands, fix.commands),
    }));
  const { isOn, rejectedScripts } = passPathsDefault(ctx, targets, fix);
  const keyIsOn = fix.passPaths === true;

  if (!keyIsOn && isOn) {
    findings.push({
      level: 'WARN',
      msg: 'A Stop fixes nothing, though every fix script takes paths. Set `passPaths` to `true` in the `fix` block of .claude/houserules.config.json to turn fix.passPaths on.',
    });
  } else if (keyIsOn && rejectedScripts.length > 0) {
    findings.push({
      level: 'WARN',
      msg: `fix.passPaths is on, but these fix scripts do not take paths: ${quoted(rejectedScripts)}. A Stop appends the turn's changed paths to each, so a script that targets \`.\` fixes the whole tree. Name scripts that take paths, such as \`eslint --fix\` and \`prettier --write\`, in \`fixCommands\`. ${DECLARE_REMEDY}`,
    });
  } else if (!keyIsOn) {
    const definedRejected = rejectedScripts.filter((script) =>
      isScriptDefined(ctx, script),
    );
    if (definedRejected.length > 0)
      findings.push({
        level: 'WARN',
        msg: `The Stop fix step runs nothing while fix.passPaths is off, and these fix scripts do not take paths: ${quoted(definedRejected)}. To turn it on, add scripts that take paths, such as ${PATH_TAKING_SCRIPTS}, name them in \`fixCommands\`, and set \`passPaths\` to \`true\` in the \`fix\` block of .claude/houserules.config.json. ${DECLARE_REMEDY}`,
      });
  }
  // CheckResult requires readouts. This check reports only findings.
  return { findings, readouts: [] };
}

function isScriptDefined(ctx: Ctx, script: string): boolean {
  const scriptSets = [
    ctx.rootPkg?.scripts,
    ...ctx.packages.map((workspace) => workspace.pkg.scripts),
  ];
  return scriptSets.some((scripts) => scripts?.[script] !== undefined);
}

function quoted(scripts: readonly string[]): string {
  return scripts.map((script) => `"${script}"`).join(', ');
}
