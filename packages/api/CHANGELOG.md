# @houserules/api

## 0.15.1

### Patch Changes

- d045af0: A new `fix.pathTakingCommands` config key declares fix scripts that take paths.
- Updated dependencies [d045af0]
  - @houserules/payload@0.10.1

## 0.15.0

### Minor Changes

- 3ba015c: The Bash and Read guards refuse printing a secrets file such as `.env`, set by `guard.secretFiles`.

### Patch Changes

- Updated dependencies [3ba015c]
  - @houserules/payload@0.10.0

## 0.14.0

### Minor Changes

- 3ea8d6a: Subagent background commands run under the `run-bounded.mjs` deadline wrapper, defaulting to `orchestrate.backgroundTimeoutMs`.

### Patch Changes

- Updated dependencies [3ea8d6a]
- Updated dependencies [3ea8d6a]
  - @houserules/payload@0.9.0

## 0.13.0

### Minor Changes

- 688a43f: `ModuleDef` and `PayloadBuilders` function members are function-typed properties, which rejects a handler with a narrower parameter.
- 688a43f: The Bash guard quotes an unquoted `--flag=GLOB` word under zsh instead of refusing it, with a `guard.zshGlob` setting.

### Patch Changes

- Updated dependencies [688a43f]
- Updated dependencies [688a43f]
  - @houserules/payload@0.8.3

## 0.12.1

### Patch Changes

- Updated dependencies [3732f6a]
  - @houserules/payload@0.8.2

## 0.12.0

### Minor Changes

- ff260b8: Exports hasModule, which answers whether a module is selected under any alias.

### Patch Changes

- @houserules/payload@0.8.1

## 0.11.1

### Patch Changes

- Updated dependencies [dc02aae]
  - @houserules/payload@0.8.1

## 0.11.0

### Minor Changes

- 7ac34e1: Add `verify.rootCommands`, root scripts that `verify-changed` runs after every package job.

### Patch Changes

- 7ac34e1: Settings hold one hook dispatcher entry per event, with the hook wiring in `.claude/scripts/hook-wiring.json`.
- 7ac34e1: The README `skillTriggers` example matches a required module under any alias.
- Updated dependencies [7ac34e1]
- Updated dependencies [7ac34e1]
- Updated dependencies [7ac34e1]
  - @houserules/payload@0.8.0

## 0.10.0

### Minor Changes

- 960b086: `houserules eject` takes ownership of an installed file, `eject --undo` gives it back, and `rules.<id>.paths` overrides a rule's globs.
- 960b086: The installed payload is gitignored by default, and `payload.commit` keeps it tracked.
- d5b8480: verify-changed `--run` starts independent package jobs together, and `verify.concurrent: false` restores the serial order.
- 1deb8dc: Add `verify-changed --paths` and `--full`, a who-verifies table, and `verify.relatedCommand` file-level tests, which worker loops use unless `orchestrate.fileLevelAcceptance` is false.
- 960b086: Session start prints the kit version and a daily notice of a newer release, which `versionCheck` turns off.

### Patch Changes

- 960b086: A SessionStart hook syncs the install to the pinned CLI version.
- 960b086: `houserules update` migrates an install with a committed payload to the ignored layout.
- 960b086: `init` turns `fix.passPaths` on when the fix scripts take paths.
- Updated dependencies [1deb8dc]
- Updated dependencies [960b086]
- Updated dependencies [d5b8480]
- Updated dependencies [577ec59]
- Updated dependencies [960b086]
- Updated dependencies [1deb8dc]
- Updated dependencies [1deb8dc]
  - @houserules/payload@0.7.0

## 0.9.0

### Minor Changes

- eac8920: The install manifest records plugins without absolute paths, and `update` keeps them.
- eac8920: Stop fixer skips missing scripts, and opt-in `fix.passPaths` scopes fixes to changed files.

### Patch Changes

- Updated dependencies [eac8920]
  - @houserules/payload@0.6.0

## 0.8.0

### Minor Changes

- 60517b4: `ModuleDef.skillTriggers` lets a module contribute its own CLAUDE.md trigger bullets.
- 34028da: Phases needing extra tools nest via `orchestrate.orchestratorTools`, or run flat without it.
- 60517b4: `ModuleDef` can declare modules it requires or optionally uses, per module or option value.

### Patch Changes

- Updated dependencies [2b40197]
  - @houserules/payload@0.5.1

## 0.7.3

### Patch Changes

- 2161dc4: Document that plugins should compile with exactOptionalPropertyTypes, which type-fest 6 requires.
- Updated dependencies [2161dc4]
- Updated dependencies [2161dc4]
  - @houserules/payload@0.5.0

## 0.7.2

### Patch Changes

- 9194d3d: `update` recognizes the em-dash hook wrapper as stock and upgrades it.
- 9194d3d: Upgrade `type-fest` to 6.
- 9194d3d: Reword the guard hook missing-script notice to say the call is blocked.

## 0.7.1

### Patch Changes

- a198513: Update removes a stale SubagentStop lint hook left by an older install.

## 0.7.0

### Minor Changes

- 482a44d: Orchestrate caps each wave at a machine-derived worker ceiling, settable via orchestrate.maxWorkers.
- 482a44d: Changeset gate skips ignored, private, and unshipped-file packages, scopes to the turn, and honors changesets.gateIgnore.

### Patch Changes

- Updated dependencies [482a44d]
- Updated dependencies [482a44d]
  - @houserules/payload@0.4.2

## 0.6.1

### Patch Changes

- Updated dependencies [77142ce]
  - @houserules/payload@0.4.1

## 0.6.0

### Minor Changes

- 940ec16: Guard hooks carry onFailure: block, so a crashed guard fails closed on Claude Code 2.1.295+.
- decb5e4: verify.timeoutMs caps each verify command, and verify-changed runs in the background instead of a subagent.
- f00d21d: Hook wrappers choose their missing-script fallback by event instead of one shared exit 1.
- cdc66de: Managed block honors an existing AGENTS.md; instructionsFile config forces either file.

### Patch Changes

- 940ec16: workerTools takes mcp__<server> patterns and doctor warns when a rule names an uncovered MCP tool.
- Updated dependencies [f00d21d]
- Updated dependencies [decb5e4]
- Updated dependencies [3be211a]
- Updated dependencies [cdc66de]
- Updated dependencies [f00d21d]
  - @houserules/payload@0.4.0

## 0.5.0

### Minor Changes

- d963842: design.mjs tries every Tailwind entry, names skipped ones, and honors design.themeEntry.
- d963842: orchestrate.workerTools appends MCP tool names to every task-worker's tools line.

### Patch Changes

- Updated dependencies [d963842]
  - @houserules/payload@0.3.2

## 0.4.1

### Patch Changes

- Updated dependencies [5a0f02c]
  - @houserules/payload@0.3.1

## 0.4.0

### Minor Changes

- f5607f0: Bash guard blocks git checkout, restore, reset --hard, clean, and switch -f by default.

### Patch Changes

- Updated dependencies [f5607f0]
  - @houserules/payload@0.3.0

## 0.3.3

### Patch Changes

- 4a119d0: Rule-conformance fixes: tighter test helper types, corrected comments and shipped prose.
- Updated dependencies [4a119d0]
  - @houserules/payload@0.2.3

## 0.3.2

### Patch Changes

- Updated dependencies [c3268ac]
  - @houserules/payload@0.2.2

## 0.3.1

### Patch Changes

- 6a5152b: External dependency versions are now managed through the pnpm workspace catalog.
- Updated dependencies [6a5152b]
  - @houserules/payload@0.2.1

## 0.3.0

### Minor Changes

- e11c60f: Three.js upstream docs now cover only the chosen framework bindings.

## 0.2.0

### Minor Changes

- cb34f11: Update refreshes kit-wired hook entries, hookFragment carries if/timeout/async, one merged Bash gate

### Patch Changes

- Updated dependencies [cb34f11]
  - @houserules/payload@0.2.0

## 0.1.1

### Patch Changes

- 269dd06: Route the missing-hook-script fallback to stderr so it is not injected as context
- Updated dependencies [269dd06]
  - @houserules/payload@0.1.1

## 0.1.0

### Minor Changes

- 359e22c: Initial release. The contract a houserules plugin codes against, split out of the installer.

  Holds the plugin API, the action union, the module definition, the settings shapes, and the
  `houserules.config.json` schema. A plugin depends on this rather than on `@houserules/cli`, so the installer
  stays out of its dependency graph. `definePlugin` types a plugin's default export, and `PluginApi`
  hands it action builders already rooted at its own `payload-dist/`, so a plugin resolves no paths of
  its own.

  Nothing here writes. `apply`, the filesystem target, and the plan engine are not reachable from this
  package. A plugin declares actions and houserules decides what they mean against the real tree, which is
  the invariant the dry-run story rests on.

  Two entry points. `@houserules/api` is the plugin contract and is the one to import.
  `@houserules/api/internal` exists so the installer can reach shared code across the package boundary,
  and is not a stable surface.

### Patch Changes

- Updated dependencies [359e22c]
  - @houserules/payload@0.1.0
