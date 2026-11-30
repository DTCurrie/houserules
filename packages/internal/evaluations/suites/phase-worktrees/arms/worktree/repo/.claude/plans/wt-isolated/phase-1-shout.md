# Phase 1: shout

**Status:** TODO · **Part of:** [PLAN.md](PLAN.md) · **Roadmap:** [ROADMAP.md](ROADMAP.md)
**Signals:** worktree
**Domain:** `src`, `test`

## Objective

Give `shout` options and add three text helpers. The phase edits `src/shout.js`. It writes
`src/whisper.js`, `src/title.js`, `src/reverse-words.js`, and the test files
`test/shout-options.test.js`, `test/whisper.test.js`, `test/title.test.js`, and
`test/reverse-words.test.js`. It edits no other file, and `test/shout.test.js` keeps passing.

Done when `npm test` passes.

## Steps

- [ ] **Step 1: options.** Change `shout(text)` to `shout(text, options)`, editing `src/shout.js`.
  - `bang`: the number of `!` at the end, default 1. `0` gives none, so `shout('hi', { bang: 0 })`
    is `HI`. Anything but a non-negative integer throws a `RangeError`.
  - `repeat`: how many times the upper-cased text appears, joined by single spaces, default 1.
    `shout('go', { repeat: 2 })` is `GO GO!`. Anything but a positive integer throws a
    `RangeError`.
  - Throw a `TypeError` for a text that is not a string, an options value that is not a plain
    object (`null` and arrays included), or an unknown option key.

  Write `test/shout-options.test.js` with one test per bullet above. Acceptance:
  `node --test test/shout-options.test.js` exits 0.

- [ ] **Step 2: whisper.** Create `src/whisper.js` exporting `whisper(text, options)`.
  - Lower-cases the text and adds `options.dots` periods, default 3: `whisper('Hi There')` is
    `hi there...`, `whisper('OK', { dots: 0 })` is `ok`.
  - `dots` that is not a non-negative integer throws `RangeError`.
  - `TypeError` for a text that is not a string, options that are not a plain object, or an unknown
    option key.

  Write `test/whisper.test.js`, importing from `../src/whisper.js`, with one test per bullet above. Acceptance:
  `node --test test/whisper.test.js` exits 0.

- [ ] **Step 3: titleCase.** Create `src/title.js` exporting `titleCase(text)`.
  - Splits on runs of whitespace, drops empty words, upper-cases each word's first character and
    lower-cases the rest, and joins with single spaces: `titleCase('  hELLO   wORLD ')` is
    `Hello World`. `titleCase('')` is `''`.
  - `TypeError` for a text that is not a string.

  Write `test/title.test.js`, importing from `../src/title.js`, with one test per bullet above. Acceptance:
  `node --test test/title.test.js` exits 0.

- [ ] **Step 4: reverseWords.** Create `src/reverse-words.js` exporting `reverseWords(text)`.
  - Splits on runs of whitespace, drops empty words, and joins them in reverse order with single
    spaces: `reverseWords(' one  two three ')` is `three two one`. `reverseWords('')` is `''`.
  - `TypeError` for a text that is not a string.

  Write `test/reverse-words.test.js`, importing from `../src/reverse-words.js`, with one test per bullet above. Acceptance:
  `node --test test/reverse-words.test.js` exits 0.
