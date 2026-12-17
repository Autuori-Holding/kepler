import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { heldBackLines, withBaseWorkflows, workflowChanges } from './ossWorkflows.mjs';

const ident = { GIT_AUTHOR_NAME: 'Zed Quokka', GIT_AUTHOR_EMAIL: 'zed@quokka.invalid', GIT_COMMITTER_NAME: 'Zed Quokka', GIT_COMMITTER_EMAIL: 'zed@quokka.invalid' };
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...ident };
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A bare repo with one commit per file set, each made from scratch, and their ids. */
function repoWith(...trees: Record<string, string>[]) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'kepler-workflows-'));
  dirs.push(root);
  const repo = join(root, 'repo.git');
  execFileSync('git', ['init', '-q', '--bare', repo], { env });
  const commits = trees.map((files, i) => {
    const work = join(root, `tree-${i}`);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, path)), { recursive: true });
      writeFileSync(join(work, path), text);
    }
    const index = { ...env, GIT_DIR: repo, GIT_WORK_TREE: work, GIT_INDEX_FILE: join(root, `index-${i}`) };
    execFileSync('git', ['add', '-A', '.'], { cwd: work, env: index });
    const tree = execFileSync('git', ['write-tree'], { cwd: work, env: index, encoding: 'utf8' }).trim();
    return execFileSync('git', ['--git-dir', repo, 'commit-tree', tree, '-m', `tree ${i}`], { env, encoding: 'utf8' }).trim();
  });
  return { repo, root, commits };
}

const show = (repo: string, spec: string) => execFileSync('git', ['--git-dir', repo, 'show', spec], { encoding: 'utf8' });
const paths = (repo: string, tree: string) => execFileSync('git', ['--git-dir', repo, 'ls-tree', '-r', '--name-only', tree], { encoding: 'utf8' }).trim().split('\n');

const main = {
  'src/a.ts': 'export const a = 1;\n',
  '.github/workflows/ci.yml': 'name: ci\non: pull_request\n',
  '.github/workflows/old.yml': 'name: old\n',
  '.github/workflows/same.yml': 'name: same\n',
  '.github/dependabot.yml': 'version: 2\n',
};
const exported = {
  'src/a.ts': 'export const a = 2;\n',
  '.github/workflows/ci.yml': 'name: ci\non: [pull_request, push]\njobs: {}\n',
  '.github/workflows/release-notify.yml': 'name: release notify\n',
  '.github/workflows/same.yml': 'name: same\n',
  '.github/dependabot.yml': 'version: 2\nupdates: []\n',
};

describe('the workflow files a sync holds back', () => {
  it('lists each workflow file the export adds, changes or removes, with its line counts', () => {
    const { repo, commits } = repoWith(main, exported);
    expect(workflowChanges(repo, commits[0], commits[1])).toEqual([
      { path: '.github/workflows/ci.yml', status: 'changed', added: '2', removed: '1' },
      { path: '.github/workflows/old.yml', status: 'removed', added: '0', removed: '1' },
      { path: '.github/workflows/release-notify.yml', status: 'added', added: '1', removed: '0' },
    ]);
  });

  it('keeps every workflow file as public main has it and everything else as the export has it', () => {
    const { repo, root, commits } = repoWith(main, exported);
    const tree = withBaseWorkflows(repo, commits[0], commits[1], join(root, 'workflow-index'));
    expect(execFileSync('git', ['--git-dir', repo, 'diff', '--name-only', commits[0], tree], { encoding: 'utf8' }).trim().split('\n')).toEqual(['.github/dependabot.yml', 'src/a.ts']);
    expect(paths(repo, tree)).toEqual(['.github/dependabot.yml', '.github/workflows/ci.yml', '.github/workflows/old.yml', '.github/workflows/same.yml', 'src/a.ts']);
    expect(show(repo, `${tree}:.github/workflows/ci.yml`)).toBe(main['.github/workflows/ci.yml']);
    expect(show(repo, `${tree}:src/a.ts`)).toBe(exported['src/a.ts']);
    expect(workflowChanges(repo, commits[0], tree)).toEqual([]);
  });

  it('changes nothing when the workflows already match', () => {
    const { repo, root, commits } = repoWith(main, { ...main, 'src/a.ts': 'export const a = 3;\n' });
    expect(workflowChanges(repo, commits[0], commits[1])).toEqual([]);
    const tree = withBaseWorkflows(repo, commits[0], commits[1], join(root, 'workflow-index'));
    expect(tree).toBe(execFileSync('git', ['--git-dir', repo, 'rev-parse', `${commits[1]}^{tree}`], { encoding: 'utf8' }).trim());
  });

  it('names each held-back file in the pull request body, and adds nothing when none is held back', () => {
    expect(heldBackLines([])).toEqual([]);
    const lines = heldBackLines([
      { path: '.github/workflows/ci.yml', status: 'changed', added: '2', removed: '1' },
      { path: '.github/workflows/release-notify.yml', status: 'added', added: '32', removed: '0' },
    ]);
    expect(lines[1]).toContain('a maintainer lands these by hand');
    expect(lines[1]).toContain('workflows-held-back artifact');
    expect(lines.slice(3)).toEqual(['- `.github/workflows/ci.yml`: changed, +2 -1', '- `.github/workflows/release-notify.yml`: added, +32 -0']);
  });
});
