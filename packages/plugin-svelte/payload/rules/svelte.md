---
paths:
  - '**/*.svelte'
  - '**/*.svelte.ts'
  - '**/*.svelte.js'
---

# Svelte 5 Best Practices

Svelte 5 with runes throughout. No Svelte 4 syntax: never `export let`, never a `$:`
reactive statement, never `on:click` or another `on:`-prefixed directive. See the
[Svelte 5 docs](https://svelte.dev/docs/svelte) and the
[Runes Guide](https://svelte.dev/docs/svelte/what-are-runes).

## Svelte MCP Server

When the `svelte-mcp` module is installed, a Svelte MCP server is available. Use it instead
of recalling API details:

- `svelte-autofixer`: **required** on any Svelte code you write, before handing it over.
  Re-run until it reports no issues.
- An agent whose tool set lacks it, such as an `/orchestrate` worker, says so in its report
  instead of skipping the step, and a repo grants it to workers through
  `orchestrate.workerTools` in `.claude/houserules.config.json`.
- `list-sections`, then `get-documentation`: when a Svelte or SvelteKit API is uncertain.
  Fetch only the sections whose `use_cases` match the task.

## Component Structure

```svelte
<script lang="ts">
import type { HTMLButtonAttributes } from 'svelte/elements';

interface Props extends HTMLButtonAttributes {
  /** Visual variant */
  variant?: 'primary' | 'secondary' | 'danger';
}

const {
  variant = 'primary',
  disabled = false,
  children,
  ...restProps
}: Props = $props();
const classes = $derived(['btn', `btn-${variant}`, disabled && 'btn-disabled']);
</script>

<button
  {...restProps}
  class={classes}
  aria-disabled={disabled || undefined}
>
  {@render children?.()}
</button>
```

- Typed `Props` interface, extending the relevant HTML attributes type when wrapping a
  native element.
- A component's `class` prop is typed `ClassValue` from `svelte/elements`, never `string`, so
  a caller can pass the array and object forms. `ClassValue` needs Svelte 5.19 or later.
- `$props()` with defaults and a rest spread onto the element.
- `$derived` for computed values. **Never derive state in an `$effect`.** `$effect` is for
  side effects only: DOM mutations, subscriptions.
- `{@render children?.()}` for composition. Never `<slot>`, always snippets.
- `$state.raw` for values that need no deep reactivity, such as a large array or buffer
  replaced wholesale, or a class instance the framework should not proxy. `untrack(() =>
value)` to read reactive state without taking a dependency.
- `$bindable()` on a prop the parent binds to with `bind:`. **Give it no fallback.** Svelte
  throws `props_invalid_value` when a parent binds `undefined` to a prop that has one. Supply
  the fallback where the value is read, as in `hidden ?? false`, or through a function
  binding. Document why the binding exists if the reason is not obvious from the prop name.
- **An event a component emits is an `on<event>` prop in lowercase**, as in `onconfirm`,
  never `onConfirm`. A callback that only sets a value the parent holds is not a callback
  prop. The value is `$bindable`, and the caller binds it, with a function binding
  `bind:x={get, set}` when it does more on set. Its getter is written inline when it is one
  expression, `bind:open={() => isOpen, setOpen}`, and is `read<X>` otherwise. A function
  prop named for the external API method it calls keeps that name.
- Never touch `window` or `document` at module scope. That code runs on the server too,
  where those globals do not exist.

## Instance Script

- **No constants or types at the top of the instance script.** That script runs once per
  instance. They go in a sibling module named for the component in kebab case, or for their
  domain. `Props` stays in the component, and so does a type that uses the component's
  `generics`. `<script module>` holds a constant only that component uses.
- **The instance script reads in this order:** `Props`, `$props()`, `use*` hooks, `$state`,
  `$derived`, then effects and registrations. A plain value that is neither `$state` nor
  `$derived` sits right after `$props()`. This order is the default. A reactive dependency
  that needs another order wins.
- **A function in the instance script is a `function` declaration.** Arrows are for markup
  handlers and callbacks. Hoisting keeps any order safe.
- **For member order, `Snippet`, `Attachment`, and the `*EventHandler` types from
  `svelte/elements` count as functions.** `Component` is a value.

## Attribute Order

Attributes and props on an element or a component read in this order:

1. The rest spread.
2. `bind:this`.
3. Other `bind:` directives.
4. `id`.
5. The label group: `label`, `aria-label`, `aria-labelledby`, `title`.
6. `class`.
7. `style` and `style:`.
8. Other attributes.
9. `role`, then other `aria-*`.
10. `data-*`.
11. Events.
12. Snippet props.
13. Attachments and `use:`, then `transition:`, `in:`, `out:`, and `animate:`.

- **Overriding spreads:** a spread that must override an attribute sits right after it, since
  a later attribute wins.
- **Other attributes:** these start with `type` and group by meaning.
- **Bounds before `value`:** `min`, `max`, and `step` come before `value`. Svelte applies
  attributes in source order, and a range input clamps a `value` set before its bounds.
- **Not enforced:** this order is document-only. `svelte/sort-attributes` matches attributes
  by name or pattern, so it cannot tell a snippet prop from another prop, and it reports
  nothing across a spread.

## Context Providers

Reactive shared state lives in `.svelte.ts` files. When the package's `svelte` peer or
dependency range is 5.40 or later, use `createContext` imported from `svelte`: it is typed and
needs no key. A package that supports earlier versions uses `getContext` and `setContext`
with `Symbol` keys, so two contexts can never collide. For either form, never declare `$state`
at module scope: on the server it is one instance shared across every request and user, so
create it inside `provide*` instead.

```typescript
// useTheme.svelte.ts, Svelte 5.40 and later
import { createContext } from 'svelte';

const [getTheme, setTheme] = createContext<ThemeContext>();

interface ThemeContext {
  readonly current: 'light' | 'dark';
  toggle: () => void;
}

export function provideTheme() {
  let theme = $state<'light' | 'dark'>('light');
  const context: ThemeContext = {
    get current() {
      return theme;
    },
    toggle: () => {
      theme = theme === 'light' ? 'dark' : 'light';
    },
  };
  setTheme(context);
  return context;
}

export function useTheme(): ThemeContext {
  return getTheme();
}
```

Before 5.40, the same file keys the context with a `Symbol` instead:

```typescript
// useTheme.svelte.ts, Svelte before 5.40
import { getContext, setContext } from 'svelte';

const THEME_KEY = Symbol('theme');

interface ThemeContext {
  readonly current: 'light' | 'dark';
  toggle: () => void;
}

export function provideTheme() {
  let theme = $state<'light' | 'dark'>('light');
  const context: ThemeContext = {
    get current() {
      return theme;
    },
    toggle: () => {
      theme = theme === 'light' ? 'dark' : 'light';
    },
  };
  setContext(THEME_KEY, context);
  return context;
}

export function useTheme(): ThemeContext {
  return getContext(THEME_KEY);
}
```

- `.svelte.ts` for any file using runes outside a `.svelte` component.
- `Symbol()` keys, for the pre-5.40 form, prevent collisions.
- Return **getters**, not plain properties, to preserve reactivity.
- **A hook file is `use<X>.svelte.ts`** when the module uses runes, and `use<X>.ts` when it
  does not. It holds `provide<X>`, which injects the context, and `use<X>`, which returns it.
  The hook is never named `use<X>Context`. `<X>Context` names the type only.
- **A hook checks its own placement.** A hook that needs its provider takes the name of the
  part that calls it, and throws `<part> must be rendered inside a <Root>.` when no provider
  set the context. When the one root every app renders always provides the context, the hook
  throws. It returns `undefined` only for a part designed to render on its own, with props as
  the fallback. A caller never pairs a hook with an assertion of its own. `getContext`
  returns `undefined` in that case, so the hook tests for it. `createContext`'s `get` throws
  a generic error instead, and its `has` function, from Svelte 5.57, lets the hook test first.

From 5.57, the hook tests with `has` before it reads:

```typescript
// useTheme.svelte.ts, Svelte 5.57 and later
const [getTheme, setTheme, hasTheme] = createContext<ThemeContext>();

export function useTheme(part: string): ThemeContext {
  if (!hasTheme()) {
    throw new Error(`${part} must be rendered inside a <ThemeRoot>.`);
  }
  return getTheme();
}
```

## Lifecycle

- **Never call `onDestroy` in a `.svelte` component.** Subscribe inside `$effect` and return
  the unsubscribe as the teardown. Setup and teardown then live in one rune, so neither moves
  without the other.
- **`onDestroy` fires only when the component unmounts.** A subscription whose inputs changed
  keeps running against the old ones. A function returned from `$effect` also runs before each
  re-run, so the subscription follows its inputs.
- **Exception:** `onDestroy` in a `.svelte.ts` composable is allowed when it releases
  something the composable registered against a context that outlives it.
- Convert a legacy `onDestroy` call when you are already editing that component, not as a
  sweep.

```svelte
<script lang="ts">
import { bus } from './bus';
import { onDestroy } from 'svelte';

const { topic }: { topic: string } = $props();

// WRONG: the subscription never follows `topic`.
const unsubscribe = bus.subscribe(topic, onmessage);
onDestroy(unsubscribe);

// RIGHT: teardown runs before each re-run and on destroy.
$effect(() => bus.subscribe(topic, onmessage));
</script>
```

## Styling

Array and object syntax for conditional classes, which is Svelte's own idiom rather than a
string template:

```svelte
<button
  class={[
    'inline-flex items-center font-medium rounded',
    { 'bg-blue-600': variant === 'primary', 'bg-red-600': variant === 'danger' },
    disabled && 'opacity-50 cursor-not-allowed',
  ]}
>
  {@render children?.()}
</button>
```

## Prettier Configuration

Set `htmlWhitespaceSensitivity: "ignore"` in the `*.svelte` override. A tag's content then
sits on its own lines, in place of the `>{label}</span\n>` workaround. Svelte 5 drops
whitespace at the start and end of a tag, so those line breaks never render.

Whitespace between two nodes still collapses to one space. Where Prettier breaks a line
between two inline siblings that touched, such as `<strong>` followed by `<em>`, a space
appears between them. A closing inline tag followed by punctuation also gains a space before
the period or comma. To find every visible change, compile each component before and after
the first reformat and compare the output.

```json
{
  "overrides": [
    {
      "files": "*.svelte",
      "options": { "htmlWhitespaceSensitivity": "ignore" }
    }
  ]
}
```

## ESLint Configuration

- **Enable `svelte/valid-compile`.** `eslint-plugin-svelte`'s recommended config leaves it
  off. Turning it on fails the lint on any warning the Svelte compiler emits: an unused
  CSS selector, a duplicate `style:` directive, a store used outside a component, and
  more, not only the `a11y_` warnings `accessibility-svelte.md` already covers where it is installed.
- **Enable `svelte/no-unused-svelte-ignore`.** It is already part of the recommended
  config, but state it explicitly if this repo builds its ESLint config from `svelte/base`
  instead. It flags a `<!-- svelte-ignore some_warning -->` comment whose warning the
  compiler no longer produces, so a stale suppression fails the lint instead of sitting
  unnoticed on markup that has since been fixed.

```js
// eslint.config.js
import svelte from 'eslint-plugin-svelte';

export default [
  ...svelte.configs.recommended,
  {
    files: ['**/*.svelte'],
    rules: {
      'svelte/valid-compile': 'error',
      'svelte/no-unused-svelte-ignore': 'error',
    },
  },
];
```

## Checked mechanically

`.claude/scripts/svelte-lint.mjs`, where installed, flags a bare `<slot>` element and, when
this repo's ESLint config imports `eslint-plugin-svelte`, an `svelte/valid-compile` or
`svelte/no-unused-svelte-ignore` rule that is not enabled. It also flags `onDestroy(` in a
file ending in `.svelte`, outside HTML comments, as `svelte/no-on-destroy-in-component`. A
`.svelte.ts` composable is allowed by path alone, and `onDestroy` inside a string or a `//`
comment within `<script>` is not caught. Run it with
`node .claude/scripts/svelte-lint.mjs <files>`. It has never run against a real corpus, only
paired fixtures, so treat a finding as a starting point and report a false positive rather than
working around it.

## Where other rules apply

- Type-system decisions, such as `interface` versus `type` and never `any`: see
  `typescript.md` if that rule is installed.
- Whether a comment should exist, and what form it takes: see `code-comments.md` if that
  rule is installed.
- Naming, function size, and dead code: see `code-cleanliness.md` if that rule is installed.
- How a sentence in a comment or doc reads: see `prose-voice.md` if that rule is installed.
- ARIA, semantics, and the `a11y_` compiler warnings: see `accessibility-svelte.md` if that
  rule is installed.
