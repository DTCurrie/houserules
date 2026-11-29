# Phase worktrees

A phase whose sub-plan's `**Signals:**` line carries `worktree` runs nested in its own git worktree
under `.claude/worktrees/`. Its builds and checks then run in a tree no sibling is editing. The
phase hands back a patch, and the dispatcher checks it and applies it to the main working tree,
unstaged. Every rule in `nested.md` still holds. This file states only what a worktree adds.

`.claude/scripts/phase-worktree.mjs` owns the mechanics. The dispatcher reads its printed lines and
its exit code, and never reads a patch body into context.

## When it applies

- **Nested only.** A `worktree` phase is never held out of the spawn for size. The owner asked for
  the isolation, and the size rule in `nested.md` would silently drop it.
- **Flat is unsupported.** A flat phase runs in the dispatcher's own checkout. `plan-lint` errors on
  a sub-plan that carries both `flat` and `worktree`. Under `--flat`, or as a milestone `owner`
  item, print `<slug> phase <N>: worktree unsupported flat, runs in the main checkout` and run it
  there with no worktree.

## Before the spawn

The dispatcher runs these after it writes the seam and sets the phase `IN PROGRESS`, because the
worktree is seeded from the main working tree as it stands:

1. **Create.** `node .claude/scripts/phase-worktree.mjs create <plan> <N>`. It prints
   `root: <path>`, `base: <tree id>`, and `install: <command>`. Keep all three. A `/` in a
   milestone member's slug becomes `-` in the worktree's name. A `create` that exits non-zero
   holds the phase. Relay its error line to the owner, and never run the phase in the main
   checkout in its place. A Bash sandbox that denies writes under `.git/` fails here.
2. **Install.** Unless `install:` is `none`, run `cd <root> && <install command>`.
3. **Build.** When the phase's acceptance commands read built output, run the repo's build in
   the worktree, as `cd <root> && pnpm build` would here. The worktree holds no gitignored
   output, so its first build and test runs are cold.
4. **Record the main checkout.**
   `git status --porcelain=v1 --untracked-files=all > .claude/worktrees/<name>.status`, run in
   the main checkout, where `<name>` is the last segment of `root:`.
5. **Spawn** with the `nested.md` brief plus `Root: <root>`. `Domain:` and `Seam:` stay
   repo-relative, and each resolves under `Root:`.

## The orchestrator in a worktree

- **Every write is under `Root:`.** Each owned path, seam path, and fixer target resolves under
  it. The plan workspace and `.claude/scripts/` are the exception. Read and write them in the main
  checkout by absolute path, even when the worktree holds a tracked copy. A plan edit made in the
  worktree lands in the patch and fails `check` as outside the domain.
- **Every command that reads the tree runs from `Root:`.** That means acceptance commands, the
  fixer, `/tidy`, typechecks, tests, and every git call, as `cd <Root> && …` or `git -C <Root>`.
  `diff-size.mjs` run from the main checkout measures the wrong tree.
- **Each worker brief carries `Root:` unchanged.**
- **The phase base is the tree id.** Write it on the `Base:` line, marked `(worktree tree)`. Read
  it back from the worktree's git directory:

  ```
  cd <Root> && node <main>/.claude/scripts/diff-size.mjs --base "$(cat "$(git rev-parse --git-dir)/houserules-base")" --paths <Domain roots>
  ```

- **No commit lines.** The §7 `git add` and `git commit` lines and the `Committed:` check are
  skipped, since the patch lands unstaged in the main working tree.
- **Ledger writes hand up**, as `nested.md` has them. A ledger script run in the worktree writes the
  worktree's copy, which `remove` deletes.
- **Report `Root:` under `Resume`**, so a respawn can reuse the worktree.

## At `DONE`

The dispatcher runs these in order. Each stops at its first failure:

1. **Patch.** `node .claude/scripts/phase-worktree.mjs patch <root>`. It prints `patch: <path>`,
   `paths: <n>`, and one touched path per line.
2. **Stray writes.** Run the step 4 status command again into
   `.claude/worktrees/<name>.status.done`, then
   `diff .claude/worktrees/<name>.status .claude/worktrees/<name>.status.done`. Each changed line
   names a main-checkout path that changed during the phase. Drop the paths under
   `.claude/plans/`, which the dispatcher and the orchestrator write in the main checkout. Drop
   the paths a patch applied in that window names, and the paths under a `Siblings:` domain that
   runs in the main checkout.
   Report any path left to the owner, and hold the phase. A worker that wrote by a main-checkout
   path escaped the patch, and `check` cannot see that write. The comparison cannot see a second
   write to a path that was already changed at the spawn, since its status line is unchanged.
3. **Check.** `node .claude/scripts/phase-worktree.mjs check <patch> --domain <Domain roots>`,
   with `--domain` left off when `Domain:` is `all`. Exit 1 prints one line per failing path.
4. **Apply.** `node .claude/scripts/phase-worktree.mjs apply <patch>`.
5. **Remove.** `node .claude/scripts/phase-worktree.mjs remove <root>`, then delete both
   `.status` files.
6. **Then the `DONE` handling** in `nested.md` "The main conversation" runs: the `ROADMAP.md`
   flip, the ledger writes, and the next spawn. The phase's verify ran in the worktree. A milestone
   barrier, or the next phase, proves the applied tree.

A `check` or `apply` that exits 1 turns the phase into a ruling for the owner. Relay the script's
lines verbatim through `AskUserQuestion`, and leave the worktree in place. Never edit a patch, and
never resolve it by hand. The owner may rerun the phase from a fresh worktree, merge it themselves,
or discard it with `remove <root> --discard`.

## `BLOCKED`, `NEEDS_RULING`, and `PARTIAL`

The worktree stays. A `Ruling:` goes to the same agent id, whose worktree is unchanged. A `PARTIAL`
respawn carries the same `Root:`, and the dispatcher skips the steps before the spawn. Only an
applied patch or the owner's `--discard` removes a worktree.

## Resume after `/clear`

Run `git worktree list --porcelain` and match each `.claude/worktrees/<plan>-<N>` entry to its
phase.

- **The phase is `IN PROGRESS` and its worktree exists.** Respawn with the same brief and that
  `Root:`. Skip the steps before the spawn. The `.status` file from the first spawn stands.
- **The phase is `IN PROGRESS` and has no worktree.** It never started, or it was removed. Run the
  steps before the spawn.
- **A worktree matches no `IN PROGRESS` phase.** Name it to the owner, and never remove it unasked.

The main tree may move under a live worktree, from an owner edit or a commit. The patch is cut
against the recorded tree id, so the seeding state stays its base. `check` at `DONE` decides
whether it still applies. The stray-write comparison will list the owner's own changes as well,
so name them as possibly the owner's when you report them.
