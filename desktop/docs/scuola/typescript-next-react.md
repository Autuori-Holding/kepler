# Code School: TypeScript, Next and React (frontend)

This page teaches agents to write TypeScript like the repos that set the standard. Every rule comes from a count done on real code from 10 repos, downloaded on 12/4/2026 in `~/.cache/scuola-repo/` (read-only, never executed). A pattern exists only if at least 3 out of 10 repos use it. Next to each pattern you will find "N/10" and the names.

The short version for agents is `skills/scuola-typescript-next-react/SKILL.md`. Examples are copied word-for-word from files and verified by `scripts/scuola/verifica-esempi.py`.

## 1. How we chose

- **Maintained in 2026.** Last push from `gh api repos/<r>` and latest release. All 10 have a push between Dec 2 and Dec 4, 2026.
- **Production use.** They are libraries and frameworks that others put in production, plus one production application framework (Payload) with 1934 TypeScript files in the `payload`, `ui` and `next` packages.
- **Recognized quality.** Type tests, package checks in CI, written rules for contributors (`AGENTS.md`, `CONTRIBUTING.md`). We did not choose by stars.
- **License.** All 10 are MIT. We can quote short lines with the license attached. AGPL, GPL and MPL repos excluded.
- **Coverage.** One repo per role: framework (Next.js, React Router, TanStack Router), data (TanStack Query), validation and API (Zod, tRPC), components (Radix, shadcn/ui), state (Zustand), production app (Payload).

## 2. The 10 repos

The 10 rows are those studied. "Use" says what kind of code it is. "Why it's school" is a fact measured by us.

| Repo (folder) | Stars | Last push | Latest release | License | Use | Why it's school |
|---|---|---|---|---|---|---|
| vercel/next.js (`nextjs`) | 143,964 | 12/4/2026 | v16.5.0 (12/2) | MIT | React framework in production everywhere | Exhaustive `switch`: 165 `satisfies never` or similar, 2441 `import type` in `next` package; `packages/next` is `strict` |
| TanStack/query (`tanstack-query`) | 50,832 | 12/4/2026 | 11/23/2026 | MIT | Async data in React, Vue, Solid, Svelte, Angular frontends | 26 public packages, all with `exports` and `files`, 3496 type tests, `knip`, `size-limit`, `publint`, `attw` in CI |
| TanStack/router (`tanstack-router`) | 15,452 | 12/4/2026 | 11/28/2026 | MIT | Router and Start framework | 41 packages, 2881 type tests, median file 48 lines, `knip` |
| shadcn-ui/ui (`shadcn-ui`) | 129,975 | 12/4/2026 | shadcn@4.24.1 (12/4) | MIT | CLI and registry of components copied into projects | Zod on command options, 0.1 `any` per 1000 lines, 646 snapshot tests |
| radix-ui/primitives (`radix-primitives`) | 19,805 | 12/4/2026 | tag 1.6.7 (no GitHub release) | MIT | Accessible unstyled components | One package per component (63), exported `Props`, 522 `ref` uses, tests with accessibility checks, `AGENTS.md` with style rules |
| colinhacks/zod (`zod`) | 44,617 | 12/2/2026 | v4.6.7 (10/12) | MIT | Schema validation, inferred types | `strict` plus `exactOptionalPropertyTypes`, 724 type tests, `madge` against cycles, rules on short comments |
| pmndrs/zustand (`zustand`) | 59,192 | 12/2/2026 | v5.1.0 (11/6) | MIT | State for React | 1765 lines total, `isolatedDeclarations` and `verbatimModuleSyntax`, React-free core plus 64-line adapter |
| remix-run/react-router (`react-router`) | 56,661 | 12/4/2026 | react-router@8.5.3 (11/24) | MIT | Router and full-stack framework | 10 packages, `verbatimModuleSyntax` and `erasableSyntaxOnly`, 352 `@param` in code docs |
| payloadcms/payload (`payload`) | 46,137 | 12/4/2026 | v3.94.2 (11/24) | MIT | CMS and app framework on Next, in production | 210,014 TypeScript lines with 1.3 `any` per 1000, `noUncheckedIndexedAccess`, 45 core packages plus adapters |
| trpc/trpc (`trpc`) | 41,022 | 12/4/2026 | v11.36.3 (12/4) | MIT | API with shared types between server and client | Lint with `no-floating-promises`, `switch-exhaustiveness-check`, `consistent-type-imports`, `no-non-null-assertion` as errors |

Studied and left out of counts to keep 10: `react-hook-form/react-hook-form` (44,934 stars, push 12/4/2026, MIT, uses Jest, single package). Excluded, with reason: `facebook/react` (code is JavaScript with Flow, not TypeScript), `vercel/swr` (last push 10/16/2026), `t3-oss/create-t3-app` (stopped since 12/2025), `documenso/documenso` and `openstatusHQ/openstatus` (AGPL, cannot quote code), `microsoft/TypeScript` (now written in Go) and `microsoft/vscode` (app too large to study in one evening). Candidates for a second round: `vitest-dev/vitest`, `TanStack/table`, `honojs/hono`, `typescript-eslint/typescript-eslint`.

A note on Next.js: the root `tsconfig.json` of the repo has `"strict": false` for tests. The `packages/next/tsconfig.json` has `"strict": true`. We count the package.

## 3. How we counted

All numbers come from scripts that read files without executing them. Only production files are counted: no tests, no `.d.ts`, no fixtures, no `node_modules`, no compiled code. Regular expressions are approximated, so numbers are orders of magnitude and not fiscal truths.

| Repo | Files | Lines | Median file | 90th percentile | `any` / 1000 lines | `@ts-ignore` | `@ts-expect-error` | `!` / 1000 lines |
|---|---|---|---|---|---|---|---|---|
| nextjs | 1577 | 304,385 | 64 | 442 | 5.5 | 61 | 100 | 0.5 |
| tanstack-query | 307 | 55,277 | 104 | 391 | 5.3 | 0 | 15 | 0.3 |
| tanstack-router | 628 | 95,068 | 48 | 344 | 7.5 | 4 | 1 | 0.9 |
| shadcn-ui | 81 | 15,306 | 127 | 438 | 0.1 | 0 | 0 | 0.1 |
| radix-primitives | 160 | 25,594 | 24 | 532 | 3.1 | 0 | 28 | 0.6 |
| zod | 134 | 39,008 | 123 | 341 | 20.4 | 16 | 0 | 0.5 |
| zustand | 15 | 1765 | 65 | 402 | 17.5 | 0 | 0 | 0 |
| react-router | 76 | 36,163 | 102 | 1057 | 3.5 | 4 | 24 | 0.5 |
| payload | 1934 | 210,014 | 57 | 258 | 1.3 | 2 | 77 | 0.9 |
| trpc | 196 | 35,868 | 114 | 357 | 7.2 | 5 | 9 | 0.3 |

What the table says: the median of a file is between 24 and 127 lines in all 10. The `!` (non-null) is under 1 per 1000 lines in all 10. `@ts-ignore` is at most 0.2 per 1000 lines in all 10. `any` however exists: from 0.1 to 20 per 1000 lines. In libraries with complex types (Zod, Zustand, TanStack) it sits inside types and signatures. In application code (Payload, shadcn) it is under 1.4. It is not true that "the best don't use `any`": they isolate it.

## 4. The patterns

Each pattern has a one-sentence rule, a count, a real example, and the rationale.

### P1. The public surface is a hand-written list

**Rule.** A package exports only what you list in `index.ts`, by name, and types with `export type`. Everything else stays internal. `package.json` contains `exports`, `files`, and `sideEffects: false`.

**Count.** Named-list index (more `export {` lines than `export *`): 8/10 — nextjs, tanstack-query, tanstack-router, shadcn-ui, radix-primitives, zod, payload, trpc. `sideEffects: false` in at least one public package: 9/10 (all except Next.js). `exports` and `files` in public packages: query, router, shadcn, zod, react-router, payload, trpc.

**Example**: `tanstack-query` `packages/query-core/src/index.ts:3-12` (MIT)

```ts
export { focusManager } from './focusManager'
export type { FocusManager } from './focusManager'
export { environmentManager } from './environmentManager'
export {
  defaultShouldDehydrateMutation,
  defaultShouldDehydrateQuery,
  dehydrate,
  dehydrateQuery,
  hydrate,
} from './hydration'
```

**Example**: `tanstack-query` `packages/query-core/package.json:52-57` (MIT)

```json
  "sideEffects": false,
  "files": [
    "build",
    "src",
    "!src/__tests__"
  ],
```

**Why.** One extra name in the list is a visible choice in a review. With `export *` an internal file becomes API without anyone deciding it. `sideEffects: false` and `files` keep the package small for importers and keep tests out.

### P2. A framework-free core and a thin adapter

**Rule.** Logic lives in a module that does not import React. The React hook or component is a few-lines adapter.

**Count.** 6/10: tanstack-query (`query-core` + `react-query`), tanstack-router (`router-core`), zustand (`vanilla.ts` + `react.ts`), trpc (`server`, `client`, `react-query`), zod (`core`, `classic`, `mini`), payload (core + `db-*` and `storage-*`).

**Example**: `zustand` `src/react.ts:26-37` (MIT)

```ts
export function useStore<TState, StateSlice>(
  api: ReadonlyStoreApi<TState>,
  selector: (state: TState) => StateSlice = identity as any,
) {
  const slice = React.useSyncExternalStore(
    api.subscribe,
    React.useCallback(() => selector(api.getState()), [api, selector]),
    () => selector(api.getInitialState()),
  )
  React.useDebugValue(slice)
  return slice
}
```

**Why.** The core tests without rendering anything. The same core serves React, Vue, and tests. The adapter stays readable at a glance.

### P3. `'use client'` at the top of the file, file by file

**Rule.** Where a package also runs in server components, every file that uses hooks or events has `'use client'` as the first line. Everything else stays server or neutral.

**Count.** 5/10: tanstack-query (22 files), tanstack-router (40), radix-primitives (45, even in the component `index.ts`), payload (526 files in `packages/ui`), nextjs (35).

**Example**: `tanstack-query` `packages/react-query/src/useQuery.ts:1-13` (MIT)

```ts
'use client'
import { QueryObserver } from '@tanstack/query-core'
import { useBaseQuery } from './useBaseQuery'
import type { DefaultError, QueryClient, QueryKey } from '@tanstack/query-core'
import type {
  DefinedInitialDataOptions,
  UndefinedInitialDataOptions,
} from './queryOptions'
import type {
  DefinedUseQueryResult,
  UseQueryOptions,
  UseQueryResult,
} from './types'
```

**Why.** A single client file drags everything it imports into the browser. Marking it on every leaf keeps the client-bound part small.

### P4. Types are imported separately

**Rule.** `import type { X }` for types, `import { x }` for values. Enforced by the compiler or lint, not by memory.

**Count.** Used in 10/10. Enforced in 5/10: zustand (`verbatimModuleSyntax`), react-router (`verbatimModuleSyntax` and lint rule), radix-primitives and trpc (`consistent-type-imports`), nextjs (`verbatimModuleSyntax` in `packages/next` and lint rule).

**Example**: `zustand` `src/react.ts:1-9` (MIT)

```ts
import React from 'react'
import { createStore } from './vanilla.ts'
import type {
  ExtractState,
  Mutate,
  StateCreator,
  StoreApi,
  StoreMutatorIdentifier,
} from './vanilla.ts'
```

**Why.** The bundler drops type-only imports without guessing. With `isolatedModules` or a compiler other than `tsc` no effect is lost by accident.

### P5. Strict `tsconfig`, with options that catch real bugs

**Rule.** `strict: true` always. Then, depending on the case, `noUncheckedIndexedAccess`, `noImplicitReturns`, `noImplicitOverride`, `verbatimModuleSyntax`, `exactOptionalPropertyTypes`.

**Count.** `strict`: 10/10. `noUncheckedIndexedAccess`: 6/10 (query, router, radix, zustand, payload, trpc; zod keeps it `false` in base). `noImplicitReturns`: 4/10 (query, router, trpc, zod). `noImplicitOverride`: 4/10 (query, zod, payload, trpc). `verbatimModuleSyntax`: 3/10 (zustand, react-router, nextjs). `exactOptionalPropertyTypes`: 2/10 (zustand, zod).

**Example**: `zustand` `tsconfig.json:2-16` (MIT)

```json
  "compilerOptions": {
    "target": "esnext",
    "strict": true,
    "jsx": "react-jsx",
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "skipLibCheck": true /* FIXME remove this once redux-devtools/extension fixes it */,
    "allowImportingTsExtensions": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "declaration": true,
    "isolatedDeclarations": true,
    "types": ["@testing-library/jest-dom/vitest"],
```

**Why.** `array[i]` becomes `T | undefined` and the compiler forces you to handle the empty case. Extra options cost little if enabled on day one and a lot if enabled later.

### P6. `unknown` at boundaries, `any` only in types, `!` almost never

**Rule.** A value coming from outside is `unknown` and gets narrowed with `typeof`, `instanceof`, or a schema. Exit early from invalid cases. `any` stays inside complex type signatures. `!` and `as` are rare and have a written reason.

**Count.** `unknown` used in 10/10 (from 22 to 1069 occurrences). `!` under 1 per 1000 lines in 10/10. `@ts-ignore` at most 0.2 per 1000 lines in 10/10. `@ts-expect-error` more frequent than `@ts-ignore` in 6/10 (query, radix, react-router, payload, trpc, nextjs). `@ts-expect-error` followed by a message in 66% of cases (169 out of 254).

**Example**: `trpc` `packages/server/src/unstable-core-do-not-import/error/TRPCError.ts:35-49` (MIT)

```ts
export function getCauseFromUnknown(cause: unknown): Error | undefined {
  if (cause instanceof Error) {
    return cause;
  }

  const type = typeof cause;
  if (type === 'undefined' || type === 'function' || cause === null) {
    return undefined;
  }

  // Primitive types just get wrapped in an error
  if (type !== 'object') {
    // oxlint-disable-next-line typescript/no-base-to-string
    return new Error(String(cause));
  }
```

**Why.** An `unknown` value cannot be used without checking it. With `any` the check disappears and the error hits production.

### P7. Unions with a discriminant field, and `satisfies never` to seal them

**Rule.** Outcomes and states are unions with a discriminant field (`success`, `status`, `type`, `kind`). A `switch` on the union ends with `default` and `x satisfies never`: if you add a case the compiler stops you.

**Count.** Unions with discriminant field: 9/10 (all except zustand: 24+ occurrences). `satisfies never` or equivalents: 5/10 (zod 19, nextjs 165, tanstack-router 5, radix-primitives 5, trpc 5). Radix writes it in its `AGENTS.md` as a rule.

**Example**: `zod` `packages/zod/src/v4/core/util.ts:243-249` (MIT)

```ts
export type SafeParseResult<T> = SafeParseSuccess<T> | SafeParseError<T>;
export type SafeParseSuccess<T> = { success: true; data: T; error?: never };
export type SafeParseError<T> = {
  success: false;
  data?: never;
  error: errors.$ZodError<T>;
};
```

**Example**: `zod` `packages/zod/src/v4/core/visit.ts:184-188` (MIT)

```ts
      default: {
        // A new built-in kind becomes a compile error here; unknown user kinds fall through.
        kind satisfies never;
        return s;
      }
```

**Example**: `radix-primitives` `AGENTS.md:57-59` (MIT)

```md
- [ ] Prefer braces for control flow statements (if, for, while, etc.) over the `one-liner` syntax
- [ ] Prefer braces for switch cases
- [ ] Explicitly check `never` cases for more exhaustive type checking (eg. `value satisfies never`)
```

**Why.** The type states what can happen. The consumer cannot forget the error case, because `data` exists only if `success` is `true`.

### P8. Errors as classes with the data you need, cause preserved

**Rule.** A domain error is a class extending `Error`, with typed fields. Anything thrown gets turned into an `Error` before use, and the original cause stays in the `cause` field.

**Count.** Classes `extends ...Error`: 8/10 (query 21, router 3, shadcn 3, zod 7, react-router 2, payload 40, trpc 11, nextjs 62). `cause` usage: 7/10 with at least 7 occurrences (query, router, radix, react-router, payload, trpc, nextjs).

**Example**: `tanstack-query` `packages/query-core/src/retryer.ts:120-128` (MIT)

```ts
export class CancelledError extends Error {
  revert?: boolean
  silent?: boolean
  constructor(options?: CancelOptions) {
    super('CancelledError')
    this.revert = options?.revert
    this.silent = options?.silent
  }
}
```

**Why.** Whoever catches the error does `instanceof` and reads fields, they don't parse strings. The original cause is not lost.

### P9. One schema at the boundary, the type comes from the schema

**Rule.** Everything coming from outside (options, configuration, request body) goes through a Zod schema with `safeParse` or `parse`. The type is inferred with `z.infer`, not rewritten by hand.

**How many.** 4/10 do this in their production code: shadcn-ui (48 uses), tanstack-router (32, validation adapters), payload (26), nextjs (34, `next.config` schema). Zod and tRPC are the mechanism itself: tRPC accepts a schema as the input parser for every procedure.

**Example**: `shadcn-ui` `packages/shadcn/src/commands/init.ts:81-95` (MIT)

```ts
export const initOptionsSchema = z.object({
  cwd: z.string(),
  name: z.string().optional(),
  preset: z.union([z.boolean(), z.string()]).optional(),
  components: z.array(z.string()).optional(),
  yes: z.boolean(),
  defaults: z.boolean(),
  force: z.boolean(),
  reinstall: z.boolean().optional(),
  silent: z.boolean(),
  isNewProject: z.boolean().default(false),
  cssVariables: z.boolean().default(true),
  rtl: z.boolean().optional(),
  pointer: z.boolean().optional(),
  base: z.enum(PRESET_BASES).optional(),
```

**Example**: `nextjs` `packages/next/src/server/config.ts:2769-2777` (MIT)

```ts
  // We only validate the config against schema in non minimal mode
  const { configSchema } =
    require('./config-schema') as typeof import('./config-schema')
  const state = configSchema.safeParse(userConfig)

  if (!state.success) {
    const [warnings, fatalErrors] = normalizeNextConfigZodErrors(state.error)
    const hasFatalErrors = fatalErrors.length > 0
```

**Why.** The type and the runtime check cannot diverge, because they are the same thing. The `!state.success` branch forces you to decide what to do with bad input.

### P10. Components: exported `<Name>Props` type, `ref`, no `default`

**Rule.** Every component has a `<Name>Props` type, built on the props of the element it wraps, exported from the index. The `ref` is forwarded. Named exports are used.

**How many.** 6/10 (radix-primitives 520 `Props` types, payload 594, nextjs 120, tanstack-router 60, react-router 45, tanstack-query 20).

**Example**: `radix-primitives` `packages/react/checkbox/src/checkbox.tsx:209-215` (MIT)

```ts
type CheckboxElement = React.ComponentRef<typeof Primitive.button>;
type PrimitiveButtonProps = React.ComponentPropsWithoutRef<typeof Primitive.button>;
interface CheckboxProps extends Omit<PrimitiveButtonProps, 'checked' | 'defaultChecked'> {
  checked?: CheckedState | undefined;
  defaultChecked?: CheckedState | undefined;
  required?: boolean | undefined;
  onCheckedChange?: { bivarianceHack(checked: CheckedState): void }['bivarianceHack'] | undefined;
```

**Why.** Whoever uses the component can pass it everything the underlying element accepts. The type name is found without searching.

### P11. Small files and functions, inputs in an object

**Rule.** Files under 130 lines median. Functions that end early with an early return. When inputs are more than three, a single object parameter with names.

**How many.** Median file between 24 and 127 lines in 10/10 (table in section 3). Root-level declared functions over 200 lines: median of 3.4 per 100 files (from 0 to 18.4); over 400 lines: median of 1.1 per 100 files (from 0 to 3.9). Functions with 5 or more positional parameters: under 7% in 10/10, 0% in four (query, radix, trpc, zustand). In the `TRPCError` above and here below: wrong cases are excluded first, then comes the happy path.

**Example**: `payload` `packages/payload/src/uploads/transformState/validateTransformState.ts:26-37` (MIT)

```ts
export function getTransformStateError({
  original,
  transformers,
  value,
}: {
  original?: Dimensions | null
  transformers: readonly UploadTransformer[]
  value: unknown
}): TransformStateError | undefined {
  if (value === null || value === undefined) {
    return undefined
  }
```

**Why.** A function that fits on a screen reads without scrolling. An object with names reads at the call site and you don't mistake the order.

### P12. Tests live next to the code and the name is a sentence about behavior

**Rule.** One test file per unit, next to the code or in a test folder of the same package. `describe` names the unit, `it` says what must happen, in English.

**How many.** Tests present in 10/10. Vitest as runner in 8/10 (query, router, shadcn, radix, zod, zustand, payload, trpc; nextjs and react-router use Jest). Names starting with "should" in 6/10 (query, router, shadcn, radix, payload, nextjs); the others use a present tense verb ("creates a store hook", "derives ui aliases"). Radix organizes `describe('given a disabled Checkbox')` by situation.

**Example**: `radix-primitives` `packages/react/checkbox/src/checkbox.test.tsx:38-52` (MIT)

```tsx
    it('should have no accessibility violations', async () => {
      expect(await axe(rendered.container)).toHaveNoViolations();
    });

    it('should toggle the indicator when clicked', async () => {
      const checkbox = screen.getByRole(CHECKBOX_ROLE);
      await act(async () => fireEvent.click(checkbox));

      let indicator = screen.queryByTestId(INDICATOR_TEST_ID);
      expect(indicator).toBeVisible();

      await act(async () => fireEvent.click(checkbox));
      indicator = screen.queryByTestId(INDICATOR_TEST_ID);
      expect(indicator).not.toBeInTheDocument();
    });
```

**Why.** When a test fails, the name is already the message. A test named after the function does not tell what broke.

### P13. Types are proven with tests

**Rule.** A library that promises a type writes a type test with `expectTypeOf`, in a `.test-d.ts` file or in the same test. An `@ts-expect-error` next to a case that must be rejected.

**How many.** 5/10 with over 150 assertions (query 3496, router 2881, trpc 772, zod 724, zustand 158).

**Example**: `zod` `packages/zod/src/v4/classic/tests/anyunknown.test.ts:13-19` (MIT)

```ts
test("check unknown inference", () => {
  const t1 = z.unknown();
  t1.optional();
  t1.nullable();
  type t1 = z.infer<typeof t1>;
  expectTypeOf<t1>().toEqualTypeOf<unknown>();
});
```

**Why.** A broken type is not caught by any normal test. Only the library user sees it.

### P14. TSDoc on public APIs: behavior, parameters, example

**Rule.** Every exported function, interface, and option has an `/** */` comment in English that says what it does, what it returns, and what can go wrong. When needed, `@param`, `@returns`, `@example`, `@deprecated` with the replacement.

**How many.** 6/10 have at least 40 `@example` in production: query 351, payload 117, nextjs 79, react-router 59, trpc 47, router 41. Zod is the declared exception: its `AGENTS.md` asks for minimal JSDoc, a single sentence.

**Example**: `tanstack-query` `packages/query-core/src/retryer.ts:22-35` (MIT)

```ts
/**
 * Runs a function with retries, and can pause, continue, or cancel it. Queries and mutations use
 * one for each fetch or execution.
 */
export interface Retryer<TData = unknown> {
  /**
   * The promise that resolves with the data, or rejects once retries are exhausted or it is
   * cancelled.
   */
  promise: Promise<TData>
  /**
   * Cancels the run, rejecting `promise` with a `CancelledError`.
   */
  cancel: (cancelOptions?: CancelOptions) => void
```

**Why.** Documentation lives where the programmer reads it, in the editor.

### P15. Comments explain why and reference the source

**Rule.** A comment says one thing the code does not say: the reason, the constraint, another project's bug, with the link. It does not narrate steps. A `TODO` says when it will be removed.

**How many.** Comments with a link to an issue, spec, or documentation: 9/10 (all except shadcn-ui; from 5 to 614 occurrences). Comments that narrate steps ("Step 1", "First,", "Then,"): under 0.6 per 1000 lines in 10/10 and zero in two (zod, zustand). Zod asks in its `AGENTS.md` for short comments, a lowercase fragment, and has a `check:comments` script in CI.

**Example**: `zustand` `src/vanilla.ts:66-72` (MIT)

```ts
  const setState: StoreApi<TState>['setState'] = (partial, replace) => {
    // TODO: Remove type assertion once https://github.com/microsoft/TypeScript/issues/37663 is resolved
    // https://github.com/microsoft/TypeScript/issues/37663#issuecomment-759728342
    const nextState =
      typeof partial === 'function'
        ? (partial as (state: TState) => TState)(state)
        : partial
```

**Example**: `trpc` `packages/server/src/unstable-core-do-not-import/error/TRPCError.ts:24-33` (MIT)

```ts
/**
 * Errors from another realm (e.g. `node:vm`, iframes) fail `instanceof Error`
 * but still carry the `[object Error]` brand.
 */
function isErrorLike(value: unknown): value is Error {
  return (
    value instanceof Error ||
    Object.prototype.toString.call(value) === '[object Error]'
  );
}
```

**Why.** The why cannot be derived from code. The link shows when the comment is no longer needed.

### P16. Separate checks and one command that runs them all

**Rule.** `typecheck`, `lint`, `format`, `test` are separate scripts. One command collects them for CI. Package and dead-code checks are added.

**How many.** Separate type, lint, and test scripts: 10/10. A formatter with a `format:check` or equivalent: 10/10 (Prettier in router, shadcn, zustand, react-router, nextjs; oxfmt in query, radix, payload, trpc; Biome in zod). Hook rules (`rules-of-hooks`): 4/10 as error (query, radix, trpc, nextjs). Dead-code or cycle checks: 4/10 (query and router with `knip`, zod with `madge --circular`, trpc with `ts-prune`). Published package check (`publint`, `attw`): 3/10 (query, router, zod).

**Example**: `zustand` `package.json:79-83` (MIT)

```json
    "test": "pnpm run \"/^test:.*/\"",
    "test:format": "prettier . --list-different",
    "test:types": "tsc --noEmit",
    "test:lint": "eslint .",
    "test:spec": "vitest run",
```

**Example**: `trpc` `.oxlintrc.json:112-116` (MIT)

```json
        // Not in typescript-eslint's presets, but we like them
        "typescript/no-non-null-assertion": "error",
        "typescript/consistent-type-imports": "error",
        "typescript/switch-exhaustiveness-check": "error",
        "max-params": ["error", 3],
```

**Why.** When a check fails, you know which one. One fewer check in CI is one more class of bug in production.

## 5. Anti-patterns: how not to write code

The examples below are ours and do not come from a repo. Each has the pattern that corrects it.

### A1. `any` to silence the compiler (P6)

Our example, not from a repo. How not to write it:

```ts
const data: any = await res.json();
return data.items.map((i: any) => i.name);
```

How to write it:

```ts
const parsed = ItemsResponse.safeParse(await res.json());
if (!parsed.success) return { ok: false, error: parsed.error };
return { ok: true, names: parsed.data.items.map((item) => item.name) };
```

### A2. `as` on data coming from outside (P6, P9)

Our example, not from a repo. How not to write it: `const user = (await res.json()) as User;`. The type promises what the server does not guarantee. How to write it: a schema with `safeParse` and the type from `z.infer`.

### A3. `@ts-ignore` without reason (P6)

Our example, not from a repo. How not to write it:

```ts
// @ts-ignore
const el = ref.current.focus();
```

How to write it:

```ts
// @ts-expect-error the DOM types of this React version lack `inert`; remove after the upgrade
<div inert="" />
```

`@ts-expect-error` breaks on its own when the problem disappears. `@ts-ignore` stays forever.

### A4. A 700-line component with twelve `useState` (P2, P10, P11)

Our example, not from a repo. How not to write it: an `XView` that loads, validates, filters, paginates, and renders everything in one function. How to write it: one hook (or a non-React module) for data and rules, small components for the parts, the view that composes them. Zustand does the core in 100 lines and the React adapter in 64.

### A5. `export *` in every index (P1)

Our example, not from a repo. How not to write it: `export * from "./internal";`. How to write it: a named list and `export type { ... }` separately, like the `index.ts` in `query-core`.

### A6. `switch` on a union without exhaustiveness (P7)

Our example, not from a repo. How not to write it:

```ts
switch (event.type) {
  case "open": return handleOpen(event);
  case "close": return handleClose(event);
}
```

How to write it:

```ts
switch (event.type) {
  case "open": return handleOpen(event);
  case "close": return handleClose(event);
  default: {
    event satisfies never;
    return;
  }
}
```

### A7. `'use client'` on a layout or a file that imports server code (P3)

Our example, not from a repo. How not to write it: `'use client'` at the top of an entire page because a button has an `onClick`. How to write it: the page stays server, the button is a separate file with `'use client'`.

### A8. The comment that narrates the code (P15)

Our example, not from a repo. How not to write it:

```ts
// Step 1: get the user
const user = await getUser(id);
// Step 2: check the user
if (!user) return null;
```

How to write it: no comment, the code reads itself. The comment serves the why: `// getUser returns null after a soft delete; callers must not treat that as an error`.

### A9. Six parameters one after another (P11)

Our example, not from a repo. How not to write it: `createInvoice(client, amount, currency, due, note, draft)`. How to write it: `createInvoice({ client, amount, currency, due, note, draft })`, like `createClientUploadReceipt` in Payload.

### A10. The test named like the function (P12)

Our example, not from a repo. How not to write it: `it("works", ...)` or `test("parseDate", ...)`. How to write it: `it("returns null for a date past the end of the month", ...)`. It says what breaks when it fails.

### A11. `catch (e) { console.log(e) }` (P8)

Our example, not from a repo. How not to write it: the error is logged and swallowed. How to write it: narrow `unknown`, wrap in an `Error` with `cause` if needed, and rethrow or return as an outcome. The tRPC library does this in `getTRPCErrorFromUnknown`.

### A12. A hand-written type next to the schema (P9)

Our example, not from a repo. How not to write it: `type Config = { port: number }` plus `const ConfigSchema = z.object({ port: z.number() })`. The two diverge at the first change. How to write it: `type Config = z.infer<typeof ConfigSchema>`.

## 6. Proposed Automated Checks

Each check has a code. "Available" means it runs with already-installed tools (`tsc`, `eslint`, `bun test`, `rg`, a dependency-free Python script). "Proposed, needs approval" means it requires a new dependency: not installed, Ciro decides. For every check that finds existing violations, we start from a baseline number and prevent it from rising (ratchet).

| Code | What it measures | Tool | Threshold | Where it runs | Status |
|---|---|---|---|---|---|
| TS-01 | Strict `tsconfig`: `strict`, `noUncheckedIndexedAccess`, `noImplicitReturns`, `noImplicitOverride`, `verbatimModuleSyntax` | `tsc --noEmit -p tsconfig.scuola.json` (a file extending the current one enabling these options) | Baseline error count, never higher; target 0 | Console gate | Available |
| TS-02 | `any`, `@ts-ignore`, `as unknown as`, `!` in production | `rg` with regexes from section 3 | `any` 0 in app code, `@ts-ignore` 0, `!` 0, `@ts-expect-error` always with message | Console gate | Available |
| TS-03 | Type-aware lint rules: `no-floating-promises`, `switch-exhaustiveness-check`, `consistent-type-imports`, `no-non-null-assertion`, `no-explicit-any` | `eslint` with `typescript-eslint` (already present via `eslint-config-next`) and `parserOptions.projectService` | 0 errors with `--max-warnings 0` | `bun run lint` | Available (config only) |
| TS-04 | `switch` on unions without `default` using `satisfies never` | `rg` plus script comparing `switch` and `satisfies never` | Every new `switch` on a union closes with `satisfies never` | Console gate | Available |
| TS-05 | Long functions at file root | Dependency-free Python script (like section 7) | No new function above 200 lines; total never rises | Console gate | Available |
| TS-06 | Long files | `wc -l` | No new file above 1000 lines; total never rises | Console gate | Available |
| TS-07 | Exports never used outside their own file | Python script (exported name searched in all other files); alternatively `knip` | Total never rises; target < 5% | Console gate | Available with script; `knip` Proposed, needs approval |
| TS-08 | Folders with too many files | `find` | No new folder above 60 files | Console gate | Available |
| TS-09 | Type tests for schemas and public types | `expectTypeOf` from `bun:test` (verify in current version) or local `Equal<A, B>` type, checked by `tsc` | One type test per exported type from `lib/schemas.ts` that isn't `z.infer` | `bun test` and `tsc` | Available (to try) |
| TS-10 | Formatting | `prettier --check`, `oxfmt --check` or `biome check` | 0 diffs | Console gate | Proposed, needs approval (no formatter installed) |
| TS-11 | `'use client'` as first line, and no `'use client'` file importing `server-only` or `lib/server` modules | `rg` | 0 violations | Console gate | Available |
| TS-12 | Comments: English, no banners, no "Step N", links for workarounds | `rg` | Banners and step narratives never rise | Console gate | Available |
| TS-13 | Test names: behavior sentence, English | `rg` on `it(`/`test(` | No single-word names or names matching a function name | `bun test` | Available |
| TS-14 | Import cycles | `madge --circular` | 0 | Console gate | Proposed, needs approval |
| TS-15 | `.mjs` scripts outside type-checking | `rg -L '@ts-check' scripts/*.mjs` | 0 files without `// @ts-check` | Console gate | Available |
| TS-16 | School example tests | `python3 -I scripts/scuola/verifica-esempi.py` | Exits 0 | Kepler CI | Available |

## 7. Application to er0s, Read-Only

Folder read: `~/Work/er0s_harness/ui` (commit `26d98271`). No writes, no builds, no `tsc`. Only `rg`, `awk`, `wc`, and Python scripts reading files. First read `AGENTS.md`, `ui/AGENTS.md`, and `ui/design-system/rules/design-system.md`: these are color and token rules, not touching TypeScript, so not counted as differences.

Codebase size: 532 production files, 110,946 lines, median 119 lines/file, 90th percentile 492. Tests: 173 files, 1514 `it`/`test`.

### Top 7 Differences

| # | Difference | Measured Number | Where | School | Check |
|---|---|---|---|---|---|
| 1 | Very long functions at file root | 81 functions > 200 lines (15.2 per 100 files) and 25 > 400 (4.7 per 100 files) | `ui/src/components/views/DocumentsView.tsx:189` (1354 lines), `McpSkillsMarketView.tsx:123` (1126), `BrowserView.tsx:126` (1045), `BillingContrattiView.tsx:152` (935), `Dashboard.tsx:69` (760) | Median 3.4 and 1.1 per 100 files; only react-router close (18.4 and 3.9) | TS-05 |
| 2 | Exports no other file uses | At least 667 of 3602 (18.5%); 129 in `lib/schemas.ts` alone | `ui/src/lib/schemas.ts` (3203 lines), `ui/src/components/core-ui.tsx:31` (`useSectionChrome`), `core-ui.tsx:116` (`Kpi`), `core-ui.tsx:222` (`Seg`) | 4/10 check dead code in CI (`knip`, `madge`, `ts-prune`) | TS-07 |
| 3 | `tsconfig` with only one strict option | `strict` only; missing `noUncheckedIndexedAccess` (6/10), `noImplicitReturns` (4/10), `noImplicitOverride` (4/10), `verbatimModuleSyntax` (3/10); `target` ES2017 vs ES2020+ in query, zod, radix | `ui/tsconfig.json:3` (`target`), `:9` (`allowJs: true`), `:11` (`strict: true`) | P5 | TS-01 |
| 4 | Lint not type-aware | 0 rules `no-floating-promises`, `switch-exhaustiveness-check`, `consistent-type-imports`, `no-non-null-assertion`; 72 `switch` in prod, 26 `default:`, 0 `satisfies never` | `ui/eslint.config.mjs:2-3` (only Next presets) | tRPC has all as errors; Next.js has `switch-exhaustiveness-check` and `consistent-type-imports`; Radix has `consistent-type-imports` | TS-03, TS-04 |
| 5 | No type tests | 0 `expectTypeOf` in 173 test files, with 288 schemas in `lib/schemas.ts` and 429 `z.infer` | `ui/src/lib/schemas.ts:1` | 5/10 test types (query 3496, router 2881) | TS-09 |
| 6 | No formatter or format check | No Prettier, oxfmt, or Biome config in `ui` or root; no `format` script | `ui/package.json:5-12` (scripts: `dev`, `build`, `start`, `lint`, `typecheck`, `test`, `build:tokens`) | 10/10 have formatter and check | TS-10 |
| 7 | Very large flat folders | 155 prod files in `ui/src/lib`, 150 in `ui/src/components/views` | `ui/src/lib/`, `ui/src/components/views/` | Largest folder per repo: median 30 files; record 131 (`payload/packages/payload/src/utilities`, many small files) | TS-08 |

Differences 1 and 2 weigh more: they cost daily to readers and changers. Differences 3 and 4 are cheapest to close: one config line, a baseline number, then a ceiling that never rises.

### What er0s Already Does Well

- `any`: 1 in 110,946 lines (school ranges 0.1 to 20 per 1000). `@ts-ignore`: 0. `!`: 0.
- `as X` on other types: 4.2 per 1000 lines, vs school 3.9 to 29.5.
- Schemas: 847 Zod uses, 429 `z.infer`, 86 `safeParse` (P9). 0 cases of `await res.json() as T`.
- `eslint-disable` with reason after `--`: 10 of 21. School 15%.
- Code splitting: `components/lazy-views.tsx` loads every view with `next/dynamic`.
- Test names: English behavior sentences (1514).
- Comments almost all English: 6 Italian lines in `ui/src` (`AccessView.tsx:384`, `:413`, `:420`, `:1111`, `app/page.tsx:6`, `app/portale/page.tsx:29`), against `AGENTS.md` rule.

### How Numbers Were Measured

Scripts live in the session working folder and are not in the repo. To rerun in Kepler: TS-05, TS-07, TS-08 need a ~30-line Python script each. Counting rules are those of section 3. Functions counted are those declared at file root (`function` or `const x = (...) => {`) up to the `}` in column 1.
