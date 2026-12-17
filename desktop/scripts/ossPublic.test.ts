import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REQUIRED, excluded, privateCheckout, published, unlisted } from './ossPaths.mjs';

const read = (path: string) => readFileSync(join(__dirname, '..', path), 'utf8');
const workflow = () => read('.github/workflows/ci.yml').replace(/^\s*#.*\n/gm, '');

describe('firecrawl/yoji pull request guards', () => {
  it('exports CI, code owners and Dependabot', () => {
    expect(REQUIRED).toEqual(['.github/workflows/ci.yml', '.github/CODEOWNERS', '.github/dependabot.yml']);
    for (const path of REQUIRED) {
      expect(excluded(path)).toBe(false);
      expect(read(path).length).toBeGreaterThan(0);
    }
  });

  it('runs CI on pull_request only, read-only, with no secrets and SHA-pinned actions', () => {
    const ci = workflow();
    const triggers = ci.slice(ci.indexOf('\non:\n'), ci.indexOf('\npermissions:'));
    expect(triggers.trim()).toBe('on:\n  pull_request:');
    expect(ci).not.toMatch(/pull_request_target|workflow_run|secrets\.|: write/);
    expect(ci).toMatch(/\npermissions:\n  contents: read\n\n/);
    const uses = [...ci.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    expect(ci).toContain('persist-credentials: false');
  });

  it('runs the typechecks, tests, the production build, a gitleaks scan and the production audit', () => {
    const ci = workflow();
    for (const step of ['pnpm install --frozen-lockfile', 'pnpm typecheck', 'pnpm test', 'pnpm build', 'gitleaks git', 'pnpm audit --prod --audit-level high']) {
      expect(ci).toContain(step);
    }
    expect(ci).toMatch(/GITLEAKS_SHA256: [0-9a-f]{64}/);
  });

  it('gives every path an owner', () => {
    const rules = read('.github/CODEOWNERS').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
    expect(rules[0]).toMatch(/^\* @\S+/);
  });

  it('groups weekly Dependabot updates for npm and GitHub Actions', () => {
    const config = read('.github/dependabot.yml');
    const updates = config.split('\n  - ').slice(1);
    expect(updates.map((u) => u.match(/^package-ecosystem: (\S+)/)?.[1])).toEqual(['npm', 'github-actions']);
    for (const update of updates) {
      expect(update).toContain('directory: /');
      expect(update).toMatch(/interval: weekly/);
      expect(update).toMatch(/groups:\n\s+[\w-]+:\n\s+patterns: \['\*'\]/);
    }
  });
});

describe('the private-only scripts in a public checkout', () => {
  it('skip with a note instead of crashing, because firecrawl/yoji has no private/', () => {
    const kepler = mkdtempSync(join(realpathSync(tmpdir()), 'kepler-public-'));
    try {
      mkdirSync(join(kepler, 'scripts'));
      for (const f of ['ossPaths.mjs', 'ossExport.mjs', 'ossSync.mjs', 'ossSyncGate.mjs', 'ossSyncPull.mjs', 'ossSyncTitles.mjs', 'ossFirstImport.mjs', 'ossImport.mjs', 'ossHistory.mjs', 'binaryText.mjs', 'leakText.mjs', 'ossWorkflows.mjs', 'releaseAuto.mjs', 'releaseVersion.mjs']) copyFileSync(join(__dirname, f), join(kepler, 'scripts', f));
      execFileSync('git', ['init', '-q'], { cwd: kepler });
      for (const [file, name] of [['ossExport.mjs', 'oss:export'], ['ossSync.mjs', 'oss:sync'], ['ossFirstImport.mjs', 'oss:first-import'], ['ossImport.mjs', 'oss:import'], ['ossHistory.mjs', 'oss:history']]) {
        const res = spawnSync(process.execPath, [join(kepler, 'scripts', file), 'HEAD'], { cwd: kepler, encoding: 'utf8', env: { ...process.env, KEPLER_SYNC_TOKEN: '' } });
        expect(res.stderr).toBe('');
        expect(res.status).toBe(0);
        expect(res.stdout).toContain(`${name}: skipped. It runs only in the private repository`);
      }
    } finally {
      rmSync(kepler, { recursive: true, force: true });
    }
  });

  it('leaves the fullscreen check, the release workflow checks, the internal design specs and the product video out of the export', () => {
    for (const path of ['scripts/fullscreen-check/run.sh', 'scripts/releaseWorkflows.test.ts', 'docs/SPEC.md', 'docs/AGENT-SPEC.md', 'docs/mockup.html', 'docs/agent-mockup.html', 'video/grounds/README.md']) expect(excluded(path)).toBe(true);
    for (const path of ['docs/agents.md', 'docs/README.md', 'scripts/leakcheck.mjs']) expect(excluded(path)).toBe(false);
  });
});

describe('the export allowlist', () => {
  it('publishes only what PUBLISHED lists, by path or glob, case for case', () => {
    for (const path of ['README.md', 'src/main/index.ts', 'src/renderer/src/App.tsx', 'convex/_generated/api.js', 'post/public/media/faces/dev.png', '.github/workflows/ci.yml', 'docs/self-hosting.md']) expect(published(path)).toBe(true);
    for (const path of ['notes.md', 'docs/new-spec.md', 'src/main/notes.md', 'src/renderer/src/assets/fonts/new.otf', 'Src/main/index.ts', 'readme.md', 'scripts/nested/tool.mjs', 'site/index.html']) expect(published(path)).toBe(false);
  });

  it('leaves EXCLUDED paths out in any case, even where PUBLISHED would list them', () => {
    for (const path of ['post/phone.tsx', 'Private/README.md', 'MOBILE/app.json', 'docs/spec.md', 'Scripts/Fullscreen-Check/run.sh']) {
      expect(excluded(path)).toBe(true);
      expect(published(path)).toBe(false);
    }
    expect(published('post/phone.ts')).toBe(true);
  });

  it('names every path that is neither published nor left out', () => {
    expect(unlisted(['src/a.ts', 'private/x.json', 'Mobile/app.json', 'docs/new-spec.md', 'notes/todo.md'])).toEqual(['docs/new-spec.md', 'notes/todo.md']);
  });

  it.skipIf(!privateCheckout(join(__dirname, '..')))('lists or leaves out every file tracked under kepler/, in the private repo the export comes from', () => {
    const tracked = execFileSync('git', ['ls-files', '-z', '.'], { cwd: join(__dirname, '..'), encoding: 'utf8' }).split('\0').filter(Boolean);
    expect(tracked.length).toBeGreaterThan(0);
    expect(unlisted(tracked)).toEqual([]);
    expect(tracked.filter((p) => p.startsWith('mobile/') && published(p))).toEqual([]);
  });
});
