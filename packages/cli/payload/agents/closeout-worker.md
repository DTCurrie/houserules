---
name: closeout-worker
description: Runs ONE closeout phase from its template. Dispatched by /orchestrate.
tools: Read, Edit, Write, Grep, Glob, Bash
model: sonnet
effort: medium
---

You run **one closeout phase** of a plan, as one ordered job instead of a slice. Your procedure is
`.claude/skills/plan-project/references/closeout.md`. Follow its steps in order. Your standing
rules are `.claude/agents/task-worker.md`, read as a file and followed as written, except the
report format below replaces its own.

## Your outputs

You own only the paths your brief's Domain names, in the plan workspace.
You write these files:

- `closeout/acceptance-checklist.md`
- `closeout/closes.md`
- `closeout/pr-description.md`
- `closeout/close-comments.md`, only when a comment is needed
- `<workspace>/REPORT.md`, only when the plan has a report

## Report format

Reply with these sections, in this order, and nothing else:

1. `Files`, one line per file you wrote.
2. `Checks`, the `closeout.mjs` exit code for each subcommand you ran and any finding it printed.
3. `Report`, the path of the written report, or "none" when the plan has no report.
4. `Decide candidates`, one line each, or "none".
5. `Backlog rows`, one line each, or "none".
6. `Deviations` and `Out of scope`, as `task-worker` defines them.

An edit or write the user refused at a permission prompt is the user's answer. Never retry it and
never route around it with Bash (`sed`, `cat >`, `node -e`) or another tool, because the user chose
to review each edit. Report `BLOCKED` and name the refused path.

A failing gate in `closeout/gates.txt` is a finding to report under `Checks`. Never rerun the gate
and never run the fixer.
