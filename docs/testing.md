# Testing layout

How tests are laid out and staged across every package in this workspace. Read this before
writing, moving, or staging tests. The shared test package's own inventory lives in
`packages/test/CLAUDE.md`.

- Tests live in a `__tests__/` **beside the code they are about**, per
  `packages/plugin-testing/payload/rules/testing.md` which this repo dogfoods. The split is
  by SUBJECT, not by layer: a fixture-driven CLI test is still a test of its one subject, so
  `src/commands/__tests__/modules.test.ts` holds both the pure `parseRequested` cases and the
  ones that drive the command against a real tree. Never add a `.e2e.test.ts` tier. If a file
  gets unwieldy, split it by CONCERN. A process test proves wiring once, and a decision a
  pure function makes is pinned at the default, so a payload script exports the function
  that decides.
- A test of shipped prose pins the clause by a stable token (a heading, a rule id, a path, a
  promised number), never by a full sentence, since a prose-voice pass rewords sentences and
  the test then fails on a change the rule did not make.
- **The filename names the unit, and every `describe` in it is about that unit.** A file named
  for a theme is a grouping, and a grouping hides which unit is covered. In `packages/cli`:
  `src/**/__tests__/`, `src/modules/__tests__/` (named for the module it covers),
  `src/commands/doctor/__tests__/` (one file per doctor check), `payload/scripts/__tests__/`,
  and `payload/__tests__/` for the two invariants over the whole built tree (`dependencies`,
  `execution`). The shared libs' own tests live at
  `packages/payload/payload/scripts/lib/__tests__/` in the standalone `@houserules/payload`
  package, not under `packages/cli/payload/scripts/lib/`, which does not exist.
- Import the shared testing modules via the **`#test/*` alias**, which resolves into
  `packages/test`. The mapping and the module inventory are in `packages/test/CLAUDE.md`.
- Stage with `useInstalledRepo()`, which copies a cached post-`init` snapshot, rather than
  running `init` in a test that is not about `init`. Otherwise one `init` regression fails
  twenty unrelated suites and names the wrong thing. `useRepo()` gives a bare repo.
- **A read from an async subsystem waits on that subsystem's own readiness signal.** That is
  the root fix the testing rule asks for when a flake comes from unsettled async. The signal is
  an event, a message, or a state the subsystem produces. A deadline that started before the
  subsystem booted is not a signal. A loaded runner can spend the whole deadline on the boot, and
  a longer timeout or a retry leaves the race in place. The example is the process-group test in
  `packages/cli/payload/scripts/__tests__/lint-format-fix.test.ts`. Its 1000ms budget timer
  started at spawn, so under a parallel suite the group was killed before the forked runner wrote
  `grandchild.pid`. The test now fakes only `setTimeout` and `clearTimeout`, waits for the runner
  to rename its finished pid file into place, and only then runs the budget out.
- Test files carry **no comments and no file header**. The `describe` name, the `it` name, and
  a named helper are the three places meaning goes.
- Keeping tests out of published tarballs is build wiring, not layout: see
  `docs/package-checks.md`.
