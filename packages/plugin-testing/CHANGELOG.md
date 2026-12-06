# @houserules/plugin-testing

## 0.3.9

### Patch Changes

- 688a43f: Rules gain code standards for TypeScript, naming, spec helpers, prose, changesets, and Svelte.

## 0.3.8

### Patch Changes

- 2a60188: Testing rules say an async read waits on its subsystem's readiness signal, and a WebGL test waits for the scene.

## 0.3.7

### Patch Changes

- ff260b8: test-layout accepts a fixtures/ subdirectory of the test directory.

## 0.3.6

### Patch Changes

- 7ac34e1: Add @houserules/plugin-wireit, and move wireit specifics out of core scripts into plugin-written extension fragments.

## 0.3.5

### Patch Changes

- 60517b4: Skills, rules, and templates now say what happens when a module they mention is absent.

## 0.3.4

### Patch Changes

- 2161dc4: Checkers fail and name the path when a file argument cannot be read.

## 0.3.3

### Patch Changes

- a198513: Rules, skills, and agent prompts are reworded for the current Claude models.

## 0.3.2

### Patch Changes

- f00d21d: Testing rules fix the header-comment exception wording and drop a stale CLAUDE.md reference.

## 0.3.1

### Patch Changes

- 5a0f02c: Prose voice requires American English and prose-lint flags British spellings.

## 0.3.0

### Minor Changes

- f2085cb: Testing rule: layers named by what a test doubles, a simulation guide, configurable test directory.

## 0.2.2

### Patch Changes

- 4a119d0: Rule-conformance fixes: tighter test helper types, corrected comments and shipped prose.

## 0.2.1

### Patch Changes

- 6a5152b: External dependency versions are now managed through the pnpm workspace catalog.

## 0.2.0

### Minor Changes

- 7b5f72a: Adopt the Jest-standard **tests** directory name for test colocation.

## 0.1.1

### Patch Changes

- 269dd06: Normalize agent frontmatter, scope testing-3d rule to tests, point svelte rule at svelte-lint, add missing script shebangs

## 0.1.0

### Minor Changes

- 359e22c: Initial release. A runner-agnostic testing rule, split into opt-in guides.

  The rule decides whether a test is worth writing, where it lives, what it covers, and how it is named. Its bar is falsifiability: a test earns its place by failing when the behavior breaks, and the rule tells you to check that by introducing the bug and watching it go red.

  Covers colocation in `__tests__/` beside the subject, splitting by subject rather than by unit-versus-end-to-end, asserting values rather than existence, and the failure modes that pass forever.

  Four opt-in guides carry what does not generalize. `testing-typescript` and `testing-javascript` hold the language half, including when a type test earns its place and the Vitest `typecheck` setting without which one asserts nothing. `testing-svelte` covers browser mode over jsdom, since jsdom under-simulates Svelte 5 effect timing, and the three-project client, ssr, and server split. `testing-3d` covers asserting scene-graph structure rather than pixels, and the mount-unmount-assert cycle that catches a disposal leak no rendering test notices.
