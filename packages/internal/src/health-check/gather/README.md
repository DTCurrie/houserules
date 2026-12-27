# Gather scripts

Eleven scripts and `SCHEMA.md`, with every pass-specific path and label turned into an argument.
Node builtins only, except `waste-audit.ts`, which imports the report command's price table from
`packages/cli/dist/` and so needs `pnpm build` first. `compaction.ts`, `keepalive.ts`, and `entrypoint.ts`
hold the record tests the other scripts share, and none of them runs on its own. Each
script's header comment is its
invocation contract. A missing required argument prints a usage line and exits 2. Keep `SCHEMA.md`
beside the scripts, because `parse-usage-report.ts` and `agent-ledger.ts` read their key lists
from it.

Run order, with `$K` for this directory, `$W` for the pass workspace, and `$P` for the directory
that holds the installs:

1. Raw reports. Run `houserules report` from each install root, one text file per repo, named
   `$W/baseline/local-report-<repo>.txt`. The scripts below read those files.
2. `node $K/assemble-local-report.ts --reports $W/baseline --out $W/imports/local-report-<date>.md --projects-root $P --repos <a,b,c> --cli-version <x.y.z> --date <YYYY-MM-DD> --older-than <x.y.z>`
3. `node $K/parse-usage-report.ts $W/imports/local-report-<date>.md $W/baseline/usage-local.json`
4. `node $K/parse-usage-report.ts $W/imports/work-report-<date>.md $W/baseline/usage-work.json`
5. `node $K/agent-ledger.ts --machine local --out $W/baseline/agent-ledger-local.json $P/<repo> $P/<repo2>`
6. `node $K/check-agent-ledger.ts --ledger $W/baseline/agent-ledger-local.json --reports $W/baseline --projects-root $P`
7. `node $K/waste-audit.ts --sessions $W/baseline/sessions.txt > $W/baseline/waste-audit.json`
   Adding `--ablate` recomputes every kind's figures with each correction rule off in turn, for a
   per-rule size of each rule's effect.
8. `node $K/wait-timeline.ts --sessions $W/baseline/sessions.txt --json $W/baseline/wait-timeline.json`
9. `node $K/doc-conformance.ts --repo <root> --issues $W/baseline/issues.json --before <capture-start> --json $W/baseline/doc-conformance.json`

10. `node $K/../study/usage-study.ts <wall|cost|friction|drift|cuts> --workspace $W --local-now <doc> --local-prev <doc> [--work-now <doc> --work-prev <doc>] [--wait-timeline <file>] [--waste-audit <file>] --current-cli <x.y.z>`
    Each `<doc>` is a file name under `$W/imports/`. Run it once per subcommand, after steps 2 to 4
    and the work report import. A pass with no work document leaves both work flags off. The last
    two flags name a file under `$W/baseline/`, `wait-timeline.json` and `waste-audit.json` by
    default.
11. `node $K/../study/zsh-count.ts --root $P --since <YYYY-MM-DD>`
    `$P` here is the projects directory of transcripts, such as `~/.claude/projects`, or one
    project directory inside it. It prints counts only.

Steps 7 to 9 need none of the earlier steps. `sessions.txt` lists one transcript per line as
`path<TAB>bytes<TAB>last-write<TAB>note<TAB>entrypoint`, with `#` lines as comments. The note and
the entrypoint may be empty, and a subagent transcript has no entrypoint. `list-sessions.ts` writes
one: `node $K/list-sessions.ts [--since <YYYY-MM-DD>] [--subagents] <transcripts-dir> > $W/baseline/sessions.txt`.
An entrypoint of `sdk-cli` marks a headless run, so a pass can read those apart from interactive
sessions.
`issues.json` is `gh issue list --json body,labels,number,title` output. `--before` takes the
capture's start time, so changesets committed during the pass stay out of the history count.

`extract-exports.ts <document> <machine> <out-dir>` writes one `<machine>--<repo>.json` file per
fenced json block of a usage document's `## Exports` section, so a pass does not hand-copy them.

Two scripts read one plan's sessions rather than a pass's baseline:

- `context-per-slice.ts --plan <slug> --plan-dir <dir> <main.jsonl>...` reports main-context
  growth per `phase-orchestrator` spawn and resume, divided by the phase's slice rows.
- `plan-doc-writes.ts --landed <iso-date> <main.jsonl>...` counts, per plan doc, the writes after
  its first one and the `plan-lint` findings that follow a write, split at `--landed`. It reads
  each main transcript's `subagents/` directory too.

On a work machine, run `agent-ledger.ts` alone with `--machine work`. It reads `~/.claude`, or
`CLAUDE_CONFIG_DIR`, and writes only `--out`. It keeps no prompt text, file content, URL, title, or
path outside `.claude/rules/`, so its output can leave the machine.

## Known defect in the workspace `cost-map.mjs`

`cost-map.mjs` is not in this kit. Its D2 check compares raw transcript records with deduplicated
turns, so it cannot validate a session against a ledger the current `agent-ledger.ts` writes,
which counts one turn per API request. A pass that copies that script repairs the comparison first.

## Schema bumps of `agent-ledger`

The ledger weights input the way the report does: 1-hour cache writes at 2, 5-minute writes at
1.25, reads at 0.1. Version 2 adds `rows[].tokens.cacheWrite1h` and `rows[].series.cacheWrite1h[]`,
read from `usage.cache_creation.ephemeral_1h_input_tokens`. The ledgers written by the 2026-11-18
pass are `agent-ledger@1`, on the older basis that weights every cache write at 1.25. Their
`weightedInput` does not equal a current report's total. Version 3 adds `rows[].entrypoint` and
changes no figure. `check-agent-ledger.ts` reads an `@1` file on that flat basis, and an `@2` or
`@3` file on the report's basis.
