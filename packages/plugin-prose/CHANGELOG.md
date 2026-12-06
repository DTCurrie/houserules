# @houserules/plugin-prose

## 0.2.7

### Patch Changes

- 688a43f: Rules gain code standards for TypeScript, naming, spec helpers, prose, changesets, and Svelte.

## 0.2.6

### Patch Changes

- ff260b8: prose-lint reads only the comments of .scss and .pcss files.

## 0.2.5

### Patch Changes

- 7ac34e1: The pr-description skill starts no Workflow, and prose-voice says a prohibition names when its step is done.
- 7ac34e1: `prose-lint` reads only the comments of a `.css` file.

## 0.2.4

### Patch Changes

- 60517b4: Rules declare the other modules they mention.

## 0.2.3

### Patch Changes

- 2161dc4: Checkers fail and name the path when a file argument cannot be read.

## 0.2.2

### Patch Changes

- a198513: Prose style allows a short closing recap in the final message.
- a198513: Rules, skills, and agent prompts are reworded for the current Claude models.

## 0.2.1

### Patch Changes

- 085af85: prose-lint reads a JavaScript or TypeScript file through its comments instead of flagging the code.
- 940ec16: Shorter tidy and verify-changed descriptions, user-run skills left out of the listing, Prose style allows one line around tool work.

## 0.2.0

### Minor Changes

- 5a0f02c: Prose voice requires American English and prose-lint flags British spellings.

## 0.1.5

### Patch Changes

- 67f79ed: The file-header exception now covers shebang scripts that also export functions.

## 0.1.4

### Patch Changes

- 459999a: prose-voice now says which form to pick for behavior-shaping guidance.
- 459999a: Skill descriptions no longer narrate the skill's internal steps.
- c3268ac: Skills, rules, and rendered CLAUDE.md sections now forbid citing ledger ids in public text.

## 0.1.3

### Patch Changes

- 6a5152b: External dependency versions are now managed through the pnpm workspace catalog.

## 0.1.2

### Patch Changes

- cb34f11: Drop duplicate payload peerDependencies, dedupe naming clause into code-cleanliness, take clack 1.x

## 0.1.1

### Patch Changes

- 269dd06: Add missing node shebangs to prose payload scripts

## 0.1.0

### Minor Changes

- 359e22c: Initial release. Comment discipline, writing voice, and a terse prose output style.

  Ships two rules. `code-comments` decides whether a comment should exist at all and what form it takes, capping inline comments and banning file headers, landmark dividers, and commented-out code. `prose-voice` governs the sentences you write in changesets, plans, docs, and review comments: plain sentences, no semicolons, no em dash where a period or comma works.

  The optional `output-prose` module installs an output style that strips packaging from replies, and `/pr-description` writes a pull request body from the branch diff.
