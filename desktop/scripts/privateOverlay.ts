// How the Vite builds and vitest resolve `@private/<name>`: kepler/private/<name>.ts when this checkout has it, otherwise
// an empty module of its own, so a test can mock each one apart. The tsconfigs say the same with a `paths` fallback to
// src/shared/noOverlay.ts.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

const MISSING = '\0kepler-private-missing:';

export function privateOverlay(root: string): Plugin {
  return {
    name: 'kepler-private-overlay',
    enforce: 'pre',
    resolveId(id) {
      const name = /^@private\/(.+)$/.exec(id)?.[1];
      if (!name) return null;
      const file = resolve(root, 'private', `${name}.ts`);
      return existsSync(file) ? file : `${MISSING}${name}`;
    },
    load: (id) => (id.startsWith(MISSING) ? 'export default {};' : null),
  };
}
