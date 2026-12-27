import { computeKeepaliveCapSeconds } from './keepalive.ts';

const MILLISECONDS_PER_SECOND = 1000;

/** What a transcript records about one foreground Bash call. */
interface ForegroundCall {
  /** The `tool_use` block's `input.command`. */
  command: unknown;
  /** The `tool_use` block's `input.timeout`, in milliseconds. */
  timeout: unknown;
  /** The result record's `toolUseResult`, which holds `timedOutAfterMs` after a timeout. */
  toolUseResult: unknown;
}

/**
 * The seconds a foreground Bash call can take on an awake host: the smaller of its timeout and
 * its keepalive cap. Wall time past this limit is read as the host being suspended. The timeout
 * is `input.timeout`, or else the result's `timedOutAfterMs`. A default timeout that neither
 * one records is never assumed.
 *
 * @returns `undefined` when the transcript records neither a timeout nor a cap.
 */
export function computeForegroundLimitSeconds({
  command,
  timeout,
  toolUseResult,
}: ForegroundCall): number | undefined {
  const milliseconds =
    typeof timeout === 'number' ? timeout : readTimedOutAfter(toolUseResult);
  const limits = [
    milliseconds === undefined
      ? undefined
      : milliseconds / MILLISECONDS_PER_SECOND,
    computeKeepaliveCapSeconds(command),
  ].filter((limit) => limit !== undefined);
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

function readTimedOutAfter(toolUseResult: unknown): number | undefined {
  return typeof toolUseResult === 'object' &&
    toolUseResult !== null &&
    'timedOutAfterMs' in toolUseResult &&
    typeof toolUseResult.timedOutAfterMs === 'number'
    ? toolUseResult.timedOutAfterMs
    : undefined;
}
