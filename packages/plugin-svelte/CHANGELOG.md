# @houserules/plugin-svelte

## 0.3.3

### Patch Changes

- 3ea8d6a: Code standards rules clarify callback props, spec fixture casing, member order, and getter naming.

## 0.3.2

### Patch Changes

- 688a43f: Rules gain code standards for TypeScript, naming, spec helpers, prose, changesets, and Svelte.

## 0.3.1

### Patch Changes

- 7ac34e1: The Context Providers rule prefers `createContext` from Svelte 5.40.

## 0.3.0

### Minor Changes

- d031728: The `svelte` module installs `svelte-reviewer`, a read-only agent that reviews one Svelte file with the autofixer and the Svelte rules.

## 0.2.2

### Patch Changes

- 60517b4: Skills, rules, and templates now say what happens when a module they mention is absent.

## 0.2.1

### Patch Changes

- 2161dc4: Checkers fail and name the path when a file argument cannot be read.

## 0.2.0

### Minor Changes

- 64d8ab7: svelte.md gains a Lifecycle section and svelte-lint flags onDestroy inside a .svelte component.

### Patch Changes

- f00d21d: Svelte context rule states why Symbol keys are required.

## 0.1.3

### Patch Changes

- d963842: orchestrate.workerTools appends MCP tool names to every task-worker's tools line.

## 0.1.2

### Patch Changes

- 6a5152b: External dependency versions are now managed through the pnpm workspace catalog.

## 0.1.1

### Patch Changes

- 269dd06: Normalize agent frontmatter, scope testing-3d rule to tests, point svelte rule at svelte-lint, add missing script shebangs

## 0.1.0

### Minor Changes

- 359e22c: Initial release. Svelte 5 authoring conventions, an opt-in SvelteKit guide, and the Svelte MCP server config.

  The rule is path-scoped to `.svelte` files and covers runes, the reactivity decisions that differ from Svelte 4, and when `$state.raw` is the right call. Opt into the SvelteKit guide for routing, load functions, and form actions. The separate `svelte-mcp` module ships the MCP server configuration.
