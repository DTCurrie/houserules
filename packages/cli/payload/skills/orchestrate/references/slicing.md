# Slicing and the seam, in depth

Open this before you draw a phase's slices. `SKILL.md` §1 carries the rules a run always needs.
This carries the cases that decide how a slice's acceptance is worded, which slices may share a
wave, and what to do when a resource cannot be partitioned.

## Reconcile the steps with the rulings, before any slice

A ruling recorded as a note while its step stayed unedited leaves a stale step, and a slice built
from it produces work the owner already ruled out. Run this once, at the start of a run, before you
draw a slice:

1. Read the sub-plan's `## Standing rulings`, its `## Notes & decisions`, and its `## Steps`, each
   in full. A phase file with no `## Standing rulings` section has notes and steps only.
2. Find the phase's last run: the latest `## Log` line in `ROADMAP.md` that names this phase. With
   none, every note counts as later.
3. Read each step against each ruling and against each note dated after that run.
4. On a step that a ruling or a later note contradicts, stop and report the contradiction to the
   user: the step, the ruling or note, and what each says. Never pick one. `--auto` does not
   override this.

It is done when each ruling and each note dated after the phase's last run has been read against the
steps, and no contradiction is left open.

The notes are never the source of a brief's `Constraints:`. That line comes from the phase's
`## Standing rulings` and `PLAN.md`'s Approach.

## Why the seam is yours to write

Writing the shared surface is small, high-leverage, and exactly the judgment you are the expensive
model for. A wave dispatched without it makes each worker guess at the others' shapes, which is the
failure that makes parallel agent work produce merge-conflicted mush.

## The two brief-authoring defects

**Both bounds on a numeric or set-valued criterion.** A cap alone lets a worker satisfy the letter
with a degenerate answer, like one token used once.

**A named source for a criterion over observed values.** Without it, a browser's own defaults count
as violations too. Both are brief-authoring defects: fix the brief, not the model.

## Why the reconcile pass pays

A criterion no slice tests is one you write yourself at the barrier, in the most expensive context
available, after the cheap workers with the right files already open have finished and gone. That is
the cost §1's reconcile pass avoids, and it is why the pass runs before dispatch rather than at
phase close. §8 checks the same list at phase close, and that is the backstop rather than the plan.

## What disjoint actually means

Two "unrelated" features that both edit a barrel export are not parallel. They serialize, or one of
them gives that file up.

## The `Removes:` value

Derive each slice's `Removes:` value while slicing, from the paths the sub-plan's steps say to
delete. Write each as an exact file path or a directory prefix ending in `/`, with no globs. Write
`none` when no step names a deletion. §5 passes these values to `removal-check` as `--allow` flags.

## Acceptance design

**A whole-suite run is not a valid slice acceptance.** Workers in a wave run in parallel, so when one
runs its acceptance its siblings are mid-edit. A red full suite there says nothing about the slice,
and it pushes the worker to either report a spurious `BLOCKED` or reach outside its owned paths to
fix a sibling's half-written file. Repo-wide verification is the wave barrier's job (§7), where the
tree is quiet.

**A green test run is not a green typecheck.** Most JS runners (vitest, bun, jest through babel) strip
types rather than check them, so a slice passes its named test file and still fails the repo's `tsc` at
the barrier. Where the repo typechecks as a separate step, give the slice both commands: the behavior
check on the owned tests, and the typecheck on the owned project. The barrier catches this either way.
It catches it after the wave closed, which costs a residue pass instead of the worker's own retry.

Two commands is the ceiling, not a starting point. Each one a slice carries is paid by every worker
in the wave at once, so a package-wide typecheck handed to four slices is four package-wide
typechecks. Prefer the narrowest command that could actually fail on this slice's changes.

**The acceptance has to be cheap enough to iterate against, because iterating is what it is for.** A
worker runs it, fixes what is red, and runs it again until it goes green. Hand it a command too slow
or too broad for that loop and it will quietly stand up a narrower proxy, iterate against that, then
run your acceptance at the end as a formality. That is two runs where you asked for one, and a green
proxy proves nothing about the command you actually named. Narrow the acceptance until it can carry
the loop. Never word the brief so the acceptance reads as a closing ceremony.

**Pair the typecheck in only when its project is quiet.** `tsc` runs per project, not per file, so a
package-scoped typecheck reads whatever a sibling is mid-write in that package, which is the same
failure as the whole-suite run above. Slices in disjoint packages can each carry their own, and that
is a reason to prefer slicing along package or tsconfig-project boundaries where the phase allows it.
When slices in one wave share a project, leave the typecheck at the barrier and **say so in the
brief**, so a worker does not add it back on its own.

**A worker's iteration loop runs file-level when the repo sets it up.** When
`.claude/houserules.config.json` sets `verify.relatedCommand` and `orchestrate.fileLevelAcceptance`
is not `false`, write the slice's test acceptance with that template, with `{files}` expanded to the
slice's owned test or source files. Otherwise keep the package-scoped form. The barrier, the phase
close, and `/ready` stay package-level. The file-level run skips tests that reach the code through a
child process, and it does not run the build first, so a green file-level run does not prove either.

## What a slice has to own

**A slice owns the tests that assert its files' behavior, or it cannot finish.** If a slice changes
`plan.ts`, it owns `plan.test.ts`. If it changes a warning string, it owns the suite asserting that
string. Get this wrong and you get one of two failures, both of which surface at the barrier in the
most expensive context you have: the worker ships a fix with no regression test, because the only
valid home was outside its `owns`, or it breaks a sibling's assertion and correctly declines to
repair it. Walk each slice's file list and ask what currently asserts these bytes.

**A slice judged against a spec carries that spec, by path.** When the plan records a format, a
standard, or a criteria doc that a slice's output has to conform to, name it on the brief's
`Reference` line. "Never hand a worker the whole plan" means the plan, not the one document the slice
is measured by. A worker left to infer a format invents one, and that surfaces at the barrier, in the
most expensive context you have, after the worker who could have gotten it right is gone.

**Orchestrator-owned files** never appear in any worker's `owns`: lockfiles, generated indexes,
barrel/export files, shared type modules, migrations, config. You edit those (§2). Workers that need
a change there **request it in their report**. They don't reach for it.

## Shared resources and lanes

**Slice by shared mutable resource, not by feature.** File ownership is the usual expression of
this, but it is not the only resource two slices can contend for. Before a wave, name everything two
slices might both write, then draw the slices so each one is owned once:

- a repo-wide formatter or fixer, which rewrites files nobody assigned it
- generated tool directories, especially gitignored ones nothing can restore
- append-only logs and ledgers, where a write inside an isolated worktree is silently discarded
  rather than conflicted
- a package's build output, when two slices in that package both need to build

**Lanes, when a resource cannot be partitioned.** Work whose SUBJECT is one of those shared
resources does not belong in the main checkout beside slices that merely read it. Give it a lane: a
worktree on its own branch, or a checkout pinned at HEAD for read-only falsification. Two costs to
plan for. A worktree needs its own dependency install, and **it does not carry gitignored files**
(list the ones it needs in `.worktreeinclude`), so a lane worker cannot be pointed at a brief by path
and cannot capture a baseline that assumes an installed tree. Give a lane worker its brief inline.
A subagent worktree branches from the default branch unless `worktree.baseRef` is `"head"`, so a worker
isolated mid-plan does not see earlier waves. It reads `.claude/agents`, `.claude/commands`, and (from
Claude Code 2.1.277) skills through from the main checkout.

## Waves across plans, and dropped slices

A quality phase planned by the `refactor-planner` agent, where installed, arrives pre-sliced: its
plan names each slice's owned paths, findings, and acceptance commands. Validate that slicing
against the rules here instead of re-deriving it.

**Slices in one wave may come from different plans.** Nothing here requires a wave's slices to share
a phase, or even a project. When several plans are in flight, drawing waves across all of them by
the resource rule above is what finds the real parallelism, and it is usually much wider than any
single plan's phase boundaries suggest. Record which plan each slice came from, and update BOTH that
plan's status and the wave's when it lands.

**When you drop a slice, re-home its scope.** A slice canceled mid-program usually carried more
than the reason it was canceled for. Read its brief before deleting it and move whatever is still
wanted into another slice, or you will rediscover the orphaned half several slices later.

## A step added mid-run

**Never schedule a step added mid-run before you compare its paths with the `Domain` of every later
phase.** A step the owner asks for mid-run lands in whatever phase is open. A later phase that slices
its work by path then works on the tree that step left behind. When the step's paths overlap a later
phase's `Domain`, ask the owner where the step belongs before you schedule it, and record the answer
in the sub-plan's `## Notes & decisions`.

The case behind this rule: mid-run, the owner asked for a folder rename as its own pull request at
the top of a stack. The dispatcher scheduled it as the last step of the current phase. The next phase
re-sliced that phase's output by path, so every later change sat on renamed paths, and the rename
could no longer ship on its own.

- "It is one small step, so it fits the open phase." Size is not the test. The overlap with a later
  `Domain` is.
- "The owner already said what they want." The owner named the change, not where it sits in the
  plan. That placement is the question to ask.

## Wave ceiling

Run `node .claude/scripts/wave-ceiling.mjs` before every dispatch and read `ceiling` from its JSON
line. It is a number you read, not a limit the harness enforces. Weigh each slice in the wave. An
acceptance that boots a test runner, type-checker, or linter counts as one worker, and a grep-or-script
acceptance counts as half. When the wave's weight is above the ceiling, dispatch the first batch up to
the ceiling, close it at a barrier like any wave, then send the next batch.

Read `share` from the same line. It is how many test workers each slice in the wave may start.
When the wave holds more than one worker, the share prefix on every acceptance command that boots a
test runner is `VITEST_MAX_WORKERS=<share>`, plus each variable a `.claude/extensions/*.json` fragment lists
under `shareVariables`, set to 1. A repo on another runner sets that runner's worker variable
instead. A wave of one worker takes no prefix, so a run alone keeps its
default pool. For a wave under the ceiling, rerun the script with `--workers <n>` and read `share`
again. The reason is measured: nine concurrent suites on 18 cores passed in 313 s at a share of 4,
and with no prefix they took 1721 s and timed out about 110 tests each.

A `Workers: <n>` line in a nested brief replaces the script's number, and a `Share: <n>` line
replaces its share. `orchestrate.maxWorkers` in
`.claude/houserules.config.json` overrides the machine-derived ceiling for the repo.

The lower slice bound is here. A brief under about three steps, or one
tiny module, merges into a sibling slice in the same domain instead of taking its own worker, since
every worker pays a cold acceptance boot.

## Dispatch details: model, tools, worktrees

- **Model and effort per slice.** Classify the slice by its shape, then pass both Agent parameters
  from the row it lands in. Omit both for the middle row, and the worker runs at the `task-worker`
  frontmatter defaults.

  | Slice shape                                                                         | `model` | `effort` |
  | ----------------------------------------------------------------------------------- | ------- | -------- |
  | Mechanical: a sweep, boilerplate, many small files under one rule, no judgment      | `haiku` | `medium` |
  | Ordinary implementation with an acceptance command to make pass                     | omit    | omit     |
  | An architecture call, a tricky seam, or a slice you would otherwise pull in-context | `opus`  | `high`   |

  The haiku row is strict. The revise loop caps at two rounds, and a haiku worker that misreads a
  seam burns both before a sonnet one would have started. When the slice has an acceptance command
  it must reason its way to, it is not mechanical, whatever its file count. Below Claude Code
  2.1.292 the `effort` parameter does not exist, so pass `model` alone.

- **Research slices.** `task-worker-research` carries `WebFetch` and `WebSearch` on top of the standing
  task-worker tools. If `.claude/agents/task-worker-research.md` is absent, dispatch `general-purpose`
  with `model: sonnet` and `effort: medium`, and paste `agents/task-worker.md` inline ahead of the
  brief, the same fallback as a missing `task-worker`.
- **A slice that names its agent.** When a slice's sub-plan names an agent, such as
  `research-spike` or `closeout-worker`, dispatch that agent with the brief. When that agent's file
  is absent from `.claude/agents/`, dispatch `task-worker` with the same brief, as `/plan-project`
  already has the implementer take an absent `research-spike`'s work.
- **A spawn refused with `Agent type not found` right after an install.** This is the new-agent
  case. The predicate is two facts: the spawn fails with that error, and the agent's file exists
  under `.claude/agents/` because an install ran this session. A new agent type can take a few minutes to become
  spawnable, and one run saw it appear after about three. Wait 60 seconds and retry, up to five
  times. When the fifth retry fails, dispatch `general-purpose` with the same brief, told to read
  and follow the installed agent file at `.claude/agents/<type>.md`, the same shape as the
  missing-`task-worker` fallback above. If the file is absent, the install did not run, so this
  bullet does not apply.
- **An agent definition edited this session.** The predicate is an agent file under
  `.claude/agents/`, or its payload source, edited this session. A spawn of that `subagent_type`
  in the same session still runs the old definition. One run saw it return the old report format.
  Start a fresh session, or spawn `general-purpose` told to read and follow the edited agent file
  as its role. This matters most when a phase acceptance asks for a rendered probe of the edited
  agent.
- **A refused report-file `Write`.** The harness refuses a subagent's `Write` of a report-named
  file, such as `REPORT.md`, at every depth and in every directory. When a worker reports that
  refusal, its standing rules in `agents/task-worker.md` have it hand back a draft under a name
  that is not a report name, with the draft's path and sha256. When that write is refused too, the
  draft comes back as text between two marker lines. Review the draft as the slice's deliverable,
  not as `BLOCKED`. One layer down, pass the path and sha256, or the marked text, up under
  `Requests`. The layer the user watches asks the user, then installs the draft byte for byte. It
  copies the file and checks the sha256, or extracts the marked text with a script, and never
  retypes it. Nobody retries the refused path through `Bash` or through a renamed final path.
- **A rule that needs an MCP tool the worker lacks.** Add the full callable name,
  `mcp__<server>__<tool>`, or the `mcp__<server>` pattern to `orchestrate.workerTools` in
  `.claude/houserules.config.json`, then run `npx houserules update`. `doctor` reports the same gap.
  Until then, run that tool yourself over each worker's files at wave close, before the fixer. One
  layer down that is the phase-orchestrator's job, and it has the tool only when
  `orchestrate.orchestratorTools` lists it. Without that, return `BLOCKED` naming the tool, and the
  main conversation runs the phase flat as `nested.md` describes.
- **Worktree isolation.** Slices inside a phase share its tree under disjoint `owns`. Wanting a
  worktree per slice usually means the slices were drawn wrong. Phases that can run together take
  the `worktree` signal by default, which `worktree-phases.md` carries.
- **Pre-slicing skills.** `/blast-radius` is for wide phases, so a small phase never pays for a
  fan-out map. `/sweep` takes a rote, repo-wide step (an import rename, an API swap) as one unit, which
  keeps the two fan-out models distinct.
