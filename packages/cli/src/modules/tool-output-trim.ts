import type {
  Action,
  CheckResult,
  Finding,
  ModuleGroup,
} from '@houserules/api';
import { hookFragment, scriptPermission } from '@houserules/api';
import { HOOK_WIRING_PATH } from '@houserules/api/internal';
import {
  eventHasDispatcher,
  readHookWiring,
} from '../commands/doctor/settings-wiring.js';
import type { Ctx } from '../detect.js';
import { script } from './copy-actions.js';

export const id = 'tool-output-trim';
export const title =
  'Tool-output trim (PostToolUse hook caps oversized tool results)';
export const group: ModuleGroup = 'optional';

const SCRIPT_NAME = 'tool-output-trim.mjs';
const MATCHER = 'Bash|Read';

export function hint(): string {
  return 'cap oversized Bash and Read results before they reach the model, keeping head and tail (PostToolUse updatedToolOutput, Claude Code 2.1.121+)';
}

export function defaultEnabled(): boolean {
  return false;
}

/**
 * A PostToolUse hook that shortens a Bash or Read result over 16 KiB to its head and tail
 * before the model sees it. It changes what the model reads, not what ran.
 */
export function plan(): Action[] {
  return [
    script(
      id,
      SCRIPT_NAME,
      'PostToolUse(Bash|Read): trim a result over 16 KiB to head plus tail',
    ),
    {
      kind: 'merge-settings',
      module: id,
      fragment: {
        ...hookFragment('PostToolUse', MATCHER, SCRIPT_NAME),
        permissions: { allow: [scriptPermission(SCRIPT_NAME)] },
      },
    },
  ];
}

function isWiredDirectly(ctx: Ctx): boolean {
  for (const group of ctx.claude.settings?.hooks?.['PostToolUse'] ?? [])
    for (const hook of group.hooks ?? [])
      if ((hook.command ?? '').includes(SCRIPT_NAME)) return true;
  return false;
}

function isWiredThroughDispatcher(ctx: Ctx): boolean {
  if (!eventHasDispatcher(ctx.claude.settings, 'PostToolUse')) return false;
  const wiringRead = readHookWiring(ctx.root);
  if (wiringRead.kind !== 'read') return false;
  const entries = wiringRead.wiring.events['PostToolUse'] ?? [];
  return entries.some((entry) => entry.script === SCRIPT_NAME);
}

/**
 * Warns when the module is installed but no PostToolUse hook runs the trim script, directly
 * or through the dispatcher, which leaves oversized results reaching the model untrimmed.
 */
export function check(ctx: Ctx): CheckResult {
  const findings: Finding[] =
    isWiredDirectly(ctx) || isWiredThroughDispatcher(ctx)
      ? []
      : [
          {
            level: 'WARN',
            msg: `tool-output-trim is installed but no PostToolUse hook runs ${SCRIPT_NAME}, either in .claude/settings.json or through ${HOOK_WIRING_PATH} — run npx houserules update to restore it`,
          },
        ];
  return { findings, readouts: [] };
}
