import { existsSync } from 'node:fs';
import { join } from 'node:path';

// What the open-source export of kepler/ publishes: only the paths and globs below. In a glob, * matches within one path
// segment, ** matches any number of segments and {a,b} matches either. A file under kepler/ that PUBLISHED doesn't list
// and EXCLUDED doesn't leave out fails the export and the leak gate, so a new file ships only once someone lists it here
// or leaves it out on purpose. PUBLISHED matches case for case. EXCLUDED wins over PUBLISHED and ignores case, so
// Private/ or MOBILE/ stays out on a case-insensitive disk too.
export const PUBLISHED = [
  '.env.example',
  '.gitignore',
  '.nvmrc',
  'CODE_OF_CONDUCT.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'NOTICE',
  'README.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'TRADEMARKS.md',
  'licenses/GPL-3.0.txt',
  'licenses/LGPL-3.0.txt',
  'licenses/THIRD_PARTY_LICENSES.txt',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'electron-builder.cjs',
  'electron.vite.config.ts',
  'tsconfig.json',
  'tsconfig.node.json',
  'tsconfig.post.json',
  'tsconfig.web.json',
  'vite.post.config.ts',
  'vite.web.config.ts',
  'vitest.config.ts',
  '.github/CODEOWNERS',
  '.github/dependabot.yml',
  '.github/pull_request_template.md',
  '.github/ISSUE_TEMPLATE/*.yml',
  '.github/workflows/*.yml',
  'docs/README.md',
  'docs/agent-cards.md',
  'docs/agents.md',
  'docs/asana.md',
  'docs/cards.md',
  'docs/google.md',
  'docs/releasing.md',
  'docs/self-hosting.md',
  'docs/slack-app-manifest.yml',
  'docs/slack.md',
  'docs/trayGlyph.svg',
  'src/**/*.{ts,tsx,css}',
  'src/renderer/index.html',
  'src/renderer/public/blank.html',
  'src/renderer/src/assets/*.{png,svg}',
  'src/renderer/src/assets/fonts/*.{woff2,txt}',
  'src/renderer/src/markdownFixtures/*.md',
  'src/shared/brands/*.{svg,png}',
  'src/shared/i18n/REVIEW.md',
  'convex/**/*.ts',
  'convex/_generated/*.js',
  'convex/tsconfig.json',
  'scripts/*.{ts,mjs,cjs,sh}',
  'resources/entitlements.mac.plist',
  'resources/*.{png,icns,ico}',
  'resources/icons/*.png',
  'post/*.{ts,tsx,css,html,md}',
  'post/public/media/**/*.{png,mp4,m4a}',
];

// What the open-source export of kepler/ leaves out: the phone app, the private overlay, the phone half of Kepler Post,
// the yoji.sh site, which deploys from this repo and credits its designer by name, the fullscreen check, which runs
// from a checkout of the private repo, the internal design specs and their mockups, the product video's backgrounds, which
// are built from the site's assets, and the release workflows' own checks, which would fail firecrawl/yoji's CI while a
// workflow change is held back (ossWorkflows.mjs).
// The leak gate (leakcheck.mjs), the export (ossExport.mjs) and the import (ossImport.mjs) share this list.
export const EXCLUDED = [
  'mobile/',
  'private/',
  'post/phone/',
  'post/phone.html',
  'post/phone.tsx',
  'site/',
  'scripts/fullscreen-check/',
  'video/',
  'scripts/releaseWorkflows.test.ts',
  'docs/SPEC.md',
  'docs/AGENT-SPEC.md',
  'docs/mockup.html',
  'docs/agent-mockup.html',
];

// What firecrawl/yoji needs to guard itself: pull request CI, code owners and Dependabot. The export fails without them.
export const REQUIRED = ['.github/workflows/ci.yml', '.github/CODEOWNERS', '.github/dependabot.yml'];

// The open-source release is the desktop app (macOS, with Windows and Linux in preview) and its Convex backend. The export
// fails when it would publish the phone app, whatever EXCLUDED says, or when a doc below stops saying which platforms
// kepler runs on and that the phone app is left out.
export const MAC_ONLY = "kepler runs on macOS today. Windows and Linux builds are in preview. The phone app isn't part of the open-source release.";
export const KEPLER_RELEASE_SCOPE = "Kepler ships a desktop beta for Arch and Omarchy. Windows and other Linux builds are previews. The phone app isn't part of the open-source release.";
export const MAC_ONLY_DOCS = ['README.md', 'docs/self-hosting.md', 'CONTRIBUTING.md'];

/** What breaks the Mac-only rule in an export of these paths, where read(path) gives a file's text. */
export const macOnlyProblems = (paths, read) => [
  ...paths.filter((p) => p.startsWith('mobile/')).map((p) => `${p} is part of the phone app`),
  ...MAC_ONLY_DOCS.filter((path) => {
    if (!paths.includes(path)) return true;
    const markdown = read(path).replace(/\s+/g, ' ');
    return !markdown.includes(MAC_ONLY) && !markdown.includes(KEPLER_RELEASE_SCOPE);
  }).map((path) => `${path} doesn't declare the desktop release scope`),
];

// No system or global git config, so no hook, template, ignore file or signing setting changes what is committed.
export const CLEAN = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };

/** The neutral identity every export commit is made as, so no commit in firecrawl/yoji names a person. */
export const EXPORT_IDENT = { GIT_AUTHOR_NAME: 'kepler export', GIT_AUTHOR_EMAIL: 'export@kepler.invalid', GIT_COMMITTER_NAME: 'kepler export', GIT_COMMITTER_EMAIL: 'export@kepler.invalid' };

/** The environment an export commit is made in: the neutral identity, dated now in UTC, so no commit shows where it was made. */
export const exportCommitEnv = (now = Date.now()) => {
  const date = `${Math.floor(now / 1000)} +0000`;
  return { ...EXPORT_IDENT, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
};

/** Whether a path relative to kepler/ stays out of the export, in any case. */
export const excluded = (path) => {
  const p = path.toLowerCase();
  return EXCLUDED.some((x) => (x.endsWith('/') ? p.startsWith(x.toLowerCase()) : p === x.toLowerCase()));
};

/** A glob from PUBLISHED as a regular expression over a whole path. */
const globRe = (glob) =>
  new RegExp(
    `^${glob.replace(/\*\*\/|\*\*|\*|\?|\{([^}]*)\}|[.+^${}()|[\]\\]/g, (m, alts) => {
      if (m === '**/') return '(?:[^/]+/)*';
      if (m === '**') return '.*';
      if (m === '*') return '[^/]*';
      if (m === '?') return '[^/]';
      if (alts !== undefined) return `(?:${alts.split(',').map((a) => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`;
      return `\\${m}`;
    })}$`,
  );
const PUBLISHED_RE = PUBLISHED.map(globRe);

/** Whether a path relative to kepler/ goes into the export: PUBLISHED lists it and EXCLUDED doesn't leave it out. */
export const published = (path) => !excluded(path) && PUBLISHED_RE.some((re) => re.test(path));

/** The paths PUBLISHED doesn't list and EXCLUDED doesn't leave out, which fail the export until one of them names them. */
export const unlisted = (paths) => paths.filter((p) => !excluded(p) && !PUBLISHED_RE.some((re) => re.test(p)));

/** What the export and the leak gate say about unlisted paths. */
export const unlistedProblem = (paths) =>
  `${paths.length === 1 ? 'this file is' : `these ${paths.length} files are`} under kepler/ but neither published nor left out:\n${paths.map((p) => `  ${p}`).join('\n')}\nAdd each to PUBLISHED in scripts/ossPaths.mjs to publish it, or to EXCLUDED to keep it private.`;

/**
 * Whether kepler/ at root is the private repo's copy, with its private/ overlay beside it. firecrawl/yoji is the export
 * itself and has no private/, so the export, sync and import scripts have nothing to do there.
 */
export const privateCheckout = (root) => existsSync(join(root, 'private'));

/** Ends a script that works only in the private repo, with a note saying so, when it runs in a public checkout. */
export function privateOnly(root, script) {
  if (privateCheckout(root)) return;
  console.log(`${script}: skipped. It runs only in the private repository kepler is exported from, and this checkout is the published copy.`);
  process.exit(0);
}
