---
paths:
  - '**/*.ts'
  - '**/*.mts'
  - '**/*.cts'
  - '**/*.tsx'
  # A Svelte component's `<script lang="ts">` block is TypeScript, and a `.svelte.ts` module
  # is TypeScript outright, so this rule applies to both. `svelte.md` defers to this file, and
  # a target that did not cover the source would leave that pointer dangling.
  - '**/*.svelte'
  - '**/*.svelte.ts'
---

# TypeScript

Assumes `strict: true`. See the [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/)
for anything this rule does not cover.

## Rule

### Type definitions

- **`interface` for object shapes, since they extend.** `type` for unions and computed types.

```typescript
interface ButtonOptions {
  variant: 'primary' | 'secondary' | 'danger';
  disabled?: boolean;
}

type ConnectionStatus = 'connected' | 'disconnected' | 'connecting';
```

- **A name for a structural type that repeats.** `[number, number]` used four times becomes
  `MinMax`. Label tuple elements where the name does not say them: `[min: number, max: number]`.

### Functions

- **A named function is a `function` declaration**, at top level and inside a function body.
  Arrows are for callbacks, object members, and a `const` typed by a named function type.
  Arrows are also for a function whose body relies on the narrowing of a captured `const`,
  since a declaration is hoisted and its body loses the narrowing. Hoisting keeps any file
  order safe, `asserts` signatures need no `const` annotation, and overloads work. Lint: core
  `func-style` with `declaration` and `allowTypeAnnotation`. It has no autofix.
- **A function member is a function-typed property**, `register: (series: Series) => void`,
  never method shorthand. Shorthand parameters are checked bivariantly even under
  `strictFunctionTypes`. The same holds in object literals, where a function member is an
  arrow property. Lint: `@typescript-eslint/method-signature-style` with `property`. It
  autofixes.

### Order

- **Members read in this order:** required readonly, optional readonly, required mutable,
  optional mutable, required functions, optional functions. A property typed as a function
  counts as a function, including through an alias. It applies to interfaces, type
  literals, classes, and object literals. A getter alone counts as readonly, and a getter with
  a setter counts as mutable. The order is a recommendation, not a requirement, because member
  order can change behavior. An object literal's key order shows through `Object.keys`,
  `JSON.stringify`, and `for...in`, a key written after a spread overrides it, and class field
  initializers run top to bottom. Where a reorder would change what the code does, keep the
  order the code needs. This clause is document-only. `@typescript-eslint/member-ordering`
  cannot express it, because `optionalityOrder` splits the whole list once and counts a
  function-typed property as a field.
- **A file reads in this order:** values, then types, then functions. Exported comes before
  unexported inside each band. A value and the type that shares its name or is derived from it
  stay together, in the values band. An enum is a value. A class is a function. So is a
  variable whose initializer is an arrow or a function expression. A value that reads another
  at module evaluation sits below it, even when that puts an unexported value first. A
  top-level statement with a side effect goes last. This clause is document-only.

### Never `any`

- **Never type untyped external data as `any`.** Use `unknown` and narrow with a type guard.

```typescript
// BAD
const data: any = JSON.parse(raw);

// GOOD
const data: unknown = JSON.parse(raw);
if (isPayload(data)) {
  console.log(data.name);
}
```

### More decisions

- **Exhaustive switches.** Give a switch over a discriminated union a `default` branch typed
  `never`, so a new variant fails at compile time instead of at runtime.
- **`@ts-expect-error`, not `@ts-ignore`.** `@ts-expect-error` fails once the error stops
  occurring. `@ts-ignore` suppresses forever.
- **Never drop a caught error. Attach it as `cause`.** Inside a `catch`, throwing anything without
  passing the error you caught loses the stack and the underlying message.
  `throw new Error('...', { cause: err })` keeps it. This covers throwing a **new** error, which is
  the common case, not only re-throwing the same object. A custom error class has to accept a
  `cause` and forward it to `super`, or none of its call sites can obey this rule.

```typescript
// BAD — the original error is gone
try {
  parse(raw);
} catch {
  throw new ConfigError('config is invalid');
}

// GOOD — the caller can still see what actually failed
try {
  parse(raw);
} catch (err) {
  throw new ConfigError('config is invalid', { cause: err });
}
```

### Where other rules apply

- Whether a comment should exist, and what form it takes: see `code-comments.md` if that rule
  is installed.
- Naming, function size, magic values, and dead code: see `code-cleanliness.md` if that rule is
  installed.
- How the sentence inside a comment reads: see `prose-voice.md` if that rule is installed.
- Formatting: the repo's own formatter owns it, not this rule.
- Import order: the repo's linter owns it only where an import-order rule is configured. Where
  none is configured, nothing enforces it and this rule makes no claim about it.
