# Rules for every worker

- English only: identifiers, comments, strings.
- TypeScript strict. No `any`, no `@ts-ignore`, no new dependency.
- Comments say why, in one short line. No banners, no step narration.
- Functions are pure: they take arrays and return new arrays, never mutate their input.
- Tests use Vitest (`import { describe, expect, it } from 'vitest'`) and exact expected values.
- Touch only the files named in the order.
