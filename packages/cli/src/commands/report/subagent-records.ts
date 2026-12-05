import type { Corpus, MainRequest } from './transcript-events.js';

/** The part of `agent-<id>.meta.json` a record keeps. The free-text `description` is never read. */
export interface SubagentMeta {
  agentType?: string;
  model?: string;
}

/**
 * One subagent transcript, as sizes and counts only. It carries no path, no loaded file's
 * name, and no meta `description`, so an export holding it has nothing to redact.
 */
export interface SubagentRecord {
  /** The parent session's key, the same `file` value minus `.jsonl` that the token rows carry. */
  session: string;
  /** The id in `agent-<id>.jsonl`. */
  agentId: string;
  /** Counted assistant turns, on the same basis as the token totals. */
  turns: number;
  /**
   * One entry per `nested_memory` load. `turn` is the 0-based index of the counted turn the
   * load preceded, so a load after the last counted turn equals `turns`.
   */
  nestedMemoryLoads: { turn: number }[];
  /** From `agent-<id>.meta.json`. Absent when that file is missing or unreadable. */
  agentType?: string;
  /** The model of the transcript's first counted assistant turn, else the meta `model`. Absent when neither exists. */
  model?: string;
  /** Cache read tokens at the first and last counted turn. Absent when no turn counted. */
  firstCacheRead?: number;
  lastCacheRead?: number;
}

/**
 * Builds one transcript's record as its lines are read. `add` takes each line's counted turn,
 * if any, and whether the line was a `nested_memory` load. The meta `model` is the fallback.
 */
export function createSubagentRecordCollector(
  session: string,
  file: string,
  meta: SubagentMeta,
): {
  add: (counted: MainRequest | undefined, isNestedMemoryLoad: boolean) => void;
  finish: () => SubagentRecord;
} {
  const record: SubagentRecord = {
    session,
    agentId: file.replace(/\.jsonl$/, '').replace(/^agent-/, ''),
    ...(meta.agentType === undefined ? {} : { agentType: meta.agentType }),
    turns: 0,
    nestedMemoryLoads: [],
  };
  return {
    add: (counted, isNestedMemoryLoad) => {
      if (counted) {
        record.turns += 1;
        record.firstCacheRead ??= counted.cacheRead;
        record.lastCacheRead = counted.cacheRead;
        if (counted.model) record.model ??= counted.model;
      }
      if (isNestedMemoryLoad)
        record.nestedMemoryLoads.push({ turn: record.turns });
    },
    finish: () => {
      if (record.model === undefined && meta.model !== undefined)
        record.model = meta.model;
      return record;
    },
  };
}

/** Every subagent transcript the corpus read, in read order. Empty when it read none. */
export function computeSubagentRecords(corpus: Corpus): SubagentRecord[] {
  return corpus.subagents;
}
