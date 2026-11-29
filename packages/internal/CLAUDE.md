# @houserules/internal

Private. Never published, never given a changeset, and nothing here ships to a user's repo.
`"private": true` in `package.json` is what keeps it off the publishable list the release gates
read, so never remove it.

- **No build step.** Node strips types at load. Relative imports carry the `.ts` extension, and
  only erasable syntax is allowed: no `enum`, no `namespace`, no parameter properties.
  `tsconfig.json` enforces both, and `check` runs it with no emit.
- **Code under `src/`, measured inputs beside it.** `fixtures/`, `benchmarks/`, and
  `evaluations/` hold suites and fixtures. eslint, prettier, knip, and `tsc` all skip them,
  because formatting or linting a fixture changes what a suite measures. Never move one into
  `src/`, and never put code a gate should check outside it.
- **A fixture graduates.** One module's fixture lives in that module's `fixtures/`. It moves to
  the shared `fixtures/` when a second module needs it.
- **Resolve paths from the checkout, not the working directory.** `src/lib/repo-root.ts` gives
  the absolute path of a file in the repo.
