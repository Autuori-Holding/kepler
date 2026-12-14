# Rules for every worker (Kepler desktop)
- TypeScript strict. No `any`, no `// @ts-ignore`, no new dependencies, no console output.
- The modules you write are pure: no DOM, no React, no Node imports, no Math.random, no Date.now.
- Write only the file named in your order. Never edit a test file.
- Comments only where the reason is not obvious, in English, one line.
- The test beside your file is the contract: every assertion must pass, without special-casing its fixtures.
