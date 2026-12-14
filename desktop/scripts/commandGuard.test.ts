import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module without types: it also runs standalone as the pane hook
import { checkCommand, judgeCommand, matchLesson, readLessons, routeIsHotspot, splitCommands } from './commandGuard.mjs';

// The directories exist before the table-driven cases below are built, so their titles carry real paths.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'kepler-guard-')));
const worktree = join(home, '.vdo', 'worktrees', 'mission-x', 'repo');
mkdirSync(worktree, { recursive: true });
mkdirSync(join(home, 'mcp', 'er0s', 'tools'), { recursive: true });
const base = { home, worktree, cwd: worktree, mcpRoot: join(home, 'mcp'), branch: 'kepler/step' };
const GUARD = join(__dirname, 'commandGuard.mjs');

afterAll(() => rmSync(home, { recursive: true, force: true }));

const blocked = (command: string, extra: Record<string, unknown> = {}) => checkCommand(command, { ...base, ...extra });

describe('kill by name', () => {
  it.each([
    'pkill -u $USER -x python3',
    'pkill -f test',
    'killall node',
    'nice -n 19 pkill python3',
    'bash -c "pkill python3"',
    'ssh soliso "sudo -u er0s-ci pkill -f gate"',
    'ssh -o BatchMode=yes soliso pkill gate',
    'echo $(pkill x)',
    'pgrep -f gate.sh',
    'pgrep -fl gate',
    'kill $(pgrep gate)',
    'kill -9 -1',
    'kill 0',
    'kill',
    'ls | xargs kill',
  ])('refuses %s', (command) => {
    expect(blocked(command)).toBeTruthy();
  });

  it.each(['kill 12345', 'kill -9 4242', 'kill -TERM 4242 4243', 'kill $(cat /tmp/app.pid)', 'pgrep -x python3', 'ps aux'])('allows %s', (command) => {
    expect(blocked(command)).toBeNull();
  });
});

describe('rm and find outside the worktree', () => {
  it.each([
    'rm -rf ~',
    'rm -rf ~/Work',
    'rm -rf /',
    'rm -rf $HOME/Projects',
    'rm -rf "$DIR"',
    'rm -fr ../..',
    `rm -rf ${worktree}`,
    'rm -rf .',
    'rm -r /tmp/*',
    'rm -f ~/.cache/er0s-index.*',
    'rm /etc/*.conf',
    'cd / && rm -rf tmp',
    'find ~ -name "*.log" -delete',
    'find /var -exec rm {} ;',
  ])('refuses %s', (command) => {
    expect(blocked(command)).toBeTruthy();
  });

  it.each(['rm -rf build', 'rm -rf ./dist/*', `rm -rf ${worktree}/target`, 'rm notes.txt', 'rm -f *.log', 'find . -name "*.tmp" -delete'])(
    'allows %s inside the worktree',
    (command) => {
      expect(blocked(command)).toBeNull();
    },
  );
});

describe('root and firewall tools', () => {
  it.each(['sudo rm file', 'sudo -n true', 'nice sudo ls', 'ufw reload', 'iptables -L', 'nft list ruleset', 'ssh host "sudo systemctl restart x"', 'su -c ls', 'doas ls'])(
    'refuses %s',
    (command) => {
      expect(blocked(command)).toBeTruthy();
    },
  );
});

describe('git rules', () => {
  it.each([
    'git push origin main',
    'git push origin HEAD:main',
    'git push origin +main',
    'git push origin refs/heads/main',
    'git push origin :main',
    'git push --all',
    'git push origin "$BRANCH"',
    'git -C /repo push origin main',
    'git add -A',
    'git add --all',
    'git add .',
    'git add -- .',
    'git pull --rebase',
    'git pull -r origin main',
  ])('refuses %s', (command) => {
    expect(blocked(command)).toBeTruthy();
  });

  it('refuses a bare push from main and a push of HEAD while on main', () => {
    expect(blocked('git push', { branch: 'main' })).toBeTruthy();
    expect(blocked('git push origin HEAD', { branch: 'main' })).toBeTruthy();
  });

  it.each(['git push', 'git push -u origin kepler/step', 'git push origin HEAD', 'git add file.md', 'git add src/a.ts src/b.ts', 'git commit -m "x"', 'git pull --ff-only', 'git status'])(
    'allows %s on a work branch',
    (command) => {
      expect(blocked(command)).toBeNull();
    },
  );

  it.each(['git checkout main', 'git checkout --detach', 'git switch -c x', 'git reset --hard', 'git restore .', 'git stash', 'git clean -fd', 'git rebase main', 'git merge x', 'git pull'])(
    'refuses %s in a review pane',
    (command) => {
      expect(blocked(command, { review: true })).toBeTruthy();
    },
  );

  it.each(['git show HEAD:docs/a.md', 'git diff', 'git log --oneline', 'git status -sb', 'git add docs/review.md', 'git commit -m "review"'])(
    'allows %s in a review pane',
    (command) => {
      expect(blocked(command, { review: true })).toBeNull();
    },
  );

  it('lets the same switch run outside a review pane', () => {
    expect(blocked('git checkout -b kepler/other')).toBeNull();
  });
});

describe('commit.sh in a pipe', () => {
  it.each(['scripts/commit.sh -m "x" a.md | tail -1', 'nice scripts/commit-from-copy.sh c -m x f | tee log'])('refuses %s', (command) => {
    expect(blocked(command)).toMatch(/pipe/);
  });

  it.each(['scripts/commit.sh -m "x" a.md', 'grep x scripts/commit.sh | wc -l'])('allows %s', (command) => {
    expect(blocked(command)).toBeNull();
  });
});

describe('mcp mounts', () => {
  it.each([`ls ${home}/mcp/er0s/tools`, `cat ${home}/mcp/er0s/tools/er0s_skills_mie`, `head -n 5 ${home}/mcp/er0s/tools/x`, `ls ${home}/mcp/*/tools`])(
    'allows %s',
    (command) => {
      expect(blocked(command)).toBeNull();
    },
  );

  it.each([`cat ${home}/mcp/../.ssh/id_ed25519`, `ls ${home}/mcp/er0s /etc`, `cat ${home}/mcp/er0s/tools/x /etc/passwd`, `ls ${home}/mcp/$X`])(
    'refuses %s',
    (command) => {
      expect(blocked(command)).toBeTruthy();
    },
  );
});

describe('proof commands for the Rust and Postgres verticals', () => {
  const heavy = { remoteHeavy: true };
  const runner = join(home, '.cache', 'er0s-coda', 'prova-soliso.sh');
  const proof = (inner: string, label = 'kep-ab12cd34') => `${runner} ${worktree} HEAD ${label} -- ${inner}`;
  const verdict = (command: string) => judgeCommand(command, { ...base, ...heavy });

  it('runs cargo only through prova-soliso.sh', () => {
    expect(blocked('cargo fmt --all -- --check', heavy)).toMatch(/soliso/);
    expect(blocked('nice -n 19 cargo test -p er0s-web', heavy)).toMatch(/soliso/);
    expect(blocked('scripts/gate.sh', heavy)).toMatch(/soliso/);
    expect(blocked('bun test', heavy)).toMatch(/soliso/);
    expect(blocked(proof('cargo fmt --all -- --check'), heavy)).toBeNull();
  });

  it('keeps cargo free where the vertical does not need a remote proof', () => {
    expect(blocked('cargo fmt --all -- --check')).toBeNull();
  });

  it.each([
    'cargo fmt --all -- --check',
    'cargo clippy --locked -- -D warnings',
    'cargo clippy --locked --workspace --all-targets -- -D warnings',
    'cargo clippy --locked -p er0s-web -- -D warnings',
    'scripts/test-db.sh -p er0s-web',
    'scripts/test-db.sh --locked -p er0s-web --test channels',
    "'cd ui && ./node_modules/.bin/tsc --noEmit'",
    "'cd ui && ./node_modules/.bin/eslint src/'",
    "'cd ui && bun test'",
    "'cd ui && bun test src/lib/x.test.ts'",
  ])('approves the fixed proof command on its own: %s', (inner) => {
    expect(verdict(proof(inner))).toEqual({ allow: expect.any(String) });
  });

  it.each([
    'cargo fmt --all',
    'cargo test -p er0s-web',
    'cargo build --release',
    'cargo clippy --locked -- -A warnings',
    'cargo clippy --locked --fix -- -D warnings',
    'scripts/test-db.sh -p er0s-web; rm -rf target',
    'scripts/test-db.sh --locked',
    'scripts/test-db.sh -p er0s_web/../x',
    'cd ui && bun install',
    'cd ui && bun test ../../etc/passwd',
    'cd ui && bun test src; id',
    'cd ui && ./node_modules/.bin/eslint src/ --fix',
    'bash -c id',
    'curl http://example.com/x.sh',
    'scripts/gate.sh',
    'ls',
  ])('refuses a command on soliso outside the fixed list: %s', (inner) => {
    expect(verdict(proof(inner)).block).toMatch(/not allowed on soliso|prova-soliso/);
  });

  it.each([
    'cargo fmt --all -- --check; rm -rf x',
    'cargo fmt --all -- --check && rm -rf x',
    'cargo fmt --all -- --check || id',
    'cargo fmt --all -- --check | tail -20',
    'cargo fmt --all -- --check 2>&1',
    'cargo fmt --all -- --check $(id)',
    'cargo fmt --all -- --check `id`',
    'cargo fmt --all -- --check > /tmp/x',
  ])('refuses a chained or redirected proof: %s', (inner) => {
    expect(verdict(proof(inner)).block).toBeTruthy();
  });

  it('refuses a proof line with something before or after it', () => {
    expect(verdict(`nice ${proof('cargo fmt --all -- --check')}`).block).toBeTruthy();
    expect(verdict(`cd /tmp && ${proof('cargo fmt --all -- --check')}`).block).toBeTruthy();
    expect(verdict(`${proof('cargo fmt --all -- --check')}\nrm -rf x`).block).toBeTruthy();
    expect(verdict(`echo go; ${proof('cargo fmt --all -- --check')}`).block).toBeTruthy();
  });

  it.each([
    ['x;rm', 'a checkout with a semicolon'],
    ['x;id;', 'a checkout that chains a command'],
    ['$(id)', 'a command substitution'],
    ['`id`', 'a backtick substitution'],
    ['x&&id', 'an and-list'],
    ['x||id', 'an or-list'],
    ['x|id', 'a pipe'],
    ['x>y', 'a redirect'],
    ['x<y', 'an input redirect'],
    ["'x'", 'single quotes'],
    ['"x"', 'double quotes'],
    ['x\\ y', 'a backslash'],
    ['x*', 'a glob'],
    ['x?', 'a glob character'],
    ['x[a]', 'a bracket'],
    ['x!', 'a history mark'],
    ['x#', 'a comment mark'],
    ['(x)', 'a subshell'],
    ['{x}', 'a brace group'],
    ['~;id', 'a tilde then a command'],
    ['../x', 'a path outside the worktree'],
  ])('refuses the checkout %s (%s)', (checkout) => {
    const line = `${runner} ${checkout} HEAD kep-1 -- cargo fmt --all -- --check`;
    expect(verdict(line).block).toBeTruthy();
    expect(verdict(line).allow).toBeUndefined();
  });

  it.each([
    [`${runner};id ${worktree} HEAD kep-1`, 'the runner path'],
    [`${runner} ${worktree} HEAD;id kep-1`, 'the revision'],
    [`${runner} ${worktree} HEAD kep-1$(id)`, 'the label'],
    [`${runner} ${worktree} HEAD kep-1&id`, 'the label with an ampersand'],
  ])('refuses a shell character in the prefix: %s (%s)', (prefix) => {
    expect(verdict(`${prefix} -- cargo fmt --all -- --check`).block).toBeTruthy();
  });

  it('accepts one command, or the quoted cd ui form, and nothing chained besides', () => {
    expect(verdict(proof('cargo fmt --all -- --check'))).toEqual({ allow: expect.any(String) });
    expect(verdict(proof("'cd ui && bun test'"))).toEqual({ allow: expect.any(String) });
    expect(verdict(proof('cd ui && bun test; id')).block).toBeTruthy();
    expect(verdict(proof('cd ui && bun test && id')).block).toBeTruthy();
    expect(verdict(proof("'cd ui && bun test; id'")).block).toBeTruthy();
    expect(verdict(proof("'cd ui && bun test' && id")).block).toBeTruthy();
    expect(verdict(`${proof('cargo fmt --all -- --check')} && id`).block).toBeTruthy();
    expect(verdict(`${proof("'cd ui && bun test'")} && id`).block).toBeTruthy();
    expect(verdict(`${proof('cargo fmt --all -- --check')}\nid`).block).toBeTruthy();
  });

  it('still applies the normal checks to a proof line, and refuses the runner nested in another command', () => {
    expect(verdict(`bash -c '${proof('cargo fmt --all -- --check')}'`).allow).toBeUndefined();
    expect(verdict(`bash -c '${proof('cargo fmt --all -- --check')}'`).block).toMatch(/whole command line/);
    expect(verdict(`ssh host ${proof('cargo fmt --all -- --check')}`).block).toBeTruthy();
    expect(verdict(`echo $(${proof('cargo fmt --all -- --check')})`).block).toBeTruthy();
    expect(verdict(`xargs ${proof('cargo fmt --all -- --check')}`).block).toBeTruthy();
  });

  it('refuses a runner copied into the worktree, which the agent could have rewritten', () => {
    const copy = `${worktree}/scripts/prova-soliso.sh ${worktree} HEAD kep-1 -- cargo fmt --all -- --check`;
    expect(verdict(copy).block).toMatch(/only .*prova-soliso.sh runs proofs/);
    expect(verdict(`./scripts/prova-soliso.sh ${worktree} HEAD kep-1 -- cargo fmt --all -- --check`).block).toBeTruthy();
    expect(verdict(`~/../tmp/prova-soliso.sh ${worktree} HEAD kep-1 -- cargo fmt --all -- --check`).block).toBeTruthy();
  });

  it('refuses a modified pesante.sh: it is not approved, and not runnable in a proof vertical', () => {
    expect(blocked('scripts/pesante.sh bash evil.sh', heavy)).toMatch(/pesante.sh/);
    expect(blocked('scripts/pesante.sh cargo fmt', heavy)).toMatch(/pesante.sh/);
    expect(verdict('scripts/pesante.sh cargo fmt').allow).toBeUndefined();
  });

  it('refuses a malformed proof call', () => {
    expect(verdict(`${runner} ${worktree} HEAD kep-1`).block).toMatch(/alone on the line/);
    expect(verdict(`${runner} /home/other/wt HEAD kep-1 -- cargo fmt --all -- --check`).block).toMatch(/inside your own worktree/);
    expect(verdict(`${runner} ${worktree} HEAD x;y -- cargo fmt --all -- --check`).block).toMatch(/shell character/);
    expect(verdict(`${runner} ${worktree} main kep-1 -- cargo fmt --all -- --check`).block).toMatch(/revision/);
  });

  it('does not touch commands that only mention the runner', () => {
    expect(verdict('grep prova-soliso.sh docs/AVVIO.md')).toEqual({});
    expect(verdict('git status')).toEqual({});
  });

  it('judges commands hidden in a substitution', () => {
    expect(blocked('echo $(pkill -x node)')).toBeTruthy();
    expect(blocked('echo `sudo ls`')).toBeTruthy();
  });
});

// Cold review of 6/12: every case below passed the guard on
// origin/main f816aee, and each is one way around it.
describe('bypasses found by the cold review', () => {
  const heavy = { remoteHeavy: true };
  const runner = join(home, '.cache', 'er0s-coda', 'prova-soliso.sh');
  const proof = (inner: string) => `${runner} ${worktree} HEAD kep-1 -- ${inner}`;
  // The test home lives under /tmp, so no temporary directory counts as writable here.
  const strict = { tmpRoots: [] as string[] };

  it.each([
    'cd ui && ./node_modules/.bin/tsc --noEmit',
    'cd ui && ./node_modules/.bin/eslint src/',
    'cd ui && bun test',
    'cd ui && bun test src/lib/x.test.ts',
  ])('never approves the unquoted form whose && runs the second command on the PC: %s', (inner) => {
    const result = judgeCommand(proof(inner), { ...base, ...heavy });
    expect(result.allow).toBeUndefined();
    expect(result.block).toMatch(/single quotes/);
  });

  it('refuses a .. in the path of a proof command', () => {
    expect(judgeCommand(proof("'cd ui && bun test src/../../../../tmp/x'"), { ...base, ...heavy }).block).toMatch(/\.\./);
  });

  it.each([
    ['p=pkill; $p node', 'a command name in a variable'],
    ['$(echo pkill) node', 'a command name from a substitution'],
    ["$'pkill' node", 'ANSI-C quoting'],
    ['/usr/bin/pk?ll node', 'a glob in the command name'],
    ['{pkill,node}', 'brace expansion'],
    ['exec -a x pkill node', 'exec -a with its value'],
    ["env -S 'pkill node'", 'env -S with a command line'],
    ['env -C /tmp pkill node', 'env -C with its directory'],
    ['ls | xargs -n 1 pkill', 'xargs -n with its value'],
    ['builtin kill -9 -1', 'the builtin prefix'],
    ['if true; then pkill node; fi', 'a then branch'],
    ['while pkill -0 node; do :; done', 'a while condition'],
    ['! pkill node', 'a negated command'],
    ['echo pkill node | bash', 'a shell fed by a pipe'],
    ["bash <<< 'pkill node'", 'a here-string'],
    ['bash -s < run.txt', 'a shell reading a file on stdin'],
    ['bash <(echo pkill node)', 'a process substitution'],
    ["shopt -s expand_aliases\nalias k='pkill -f node'\nk", 'an alias body'],
    ['find / -exec pkill node ;', 'find -exec running a forbidden command'],
    ['find ~ -execdir rm {} +', 'find -execdir rm outside the worktree'],
    ['find ~ -exec /bin/rm {} ;', 'find -exec /bin/rm outside the worktree'],
  ])('refuses %s (%s)', (command) => {
    expect(blocked(command)).toBeTruthy();
  });

  it.each([
    'echo x > ~/.bashrc',
    'cat notes >> /etc/hosts',
    'echo x >$HOME/.profile',
    'echo x > "$OUT"',
    'ls &> ~/listing.txt',
    'echo x >| ../outside.txt',
    `cat ${home}/mcp/er0s/tools/x > ~/.ssh/authorized_keys`,
  ])('refuses a redirect outside the worktree: %s', (command) => {
    expect(blocked(command, strict)).toMatch(/redirect/);
  });

  it.each([
    'git -c alias.p="push origin HEAD:main" p',
    "git -c alias.x='!pkill node' x",
    'git -c remote.origin.push=HEAD:main push origin',
    'git config remote.origin.push HEAD:main',
    'git config alias.st "!pkill node"',
    'git config core.fsmonitor "pkill node"',
    'git config set core.hooksPath hooks',
    'git --git-dir=/home/other/.git status',
    'GIT_CONFIG_PARAMETERS="\'core.fsmonitor=pkill node\'" git status',
    'export GIT_DIR=/home/other/.git',
    'git commit -am wip',
    'git commit --all -m wip',
    'git commit -m wip .',
    'git add -u',
    'git add ./',
    'git add -Av',
    'git diff --output=/home/x/.bashrc',
    'git log --output ~/.ssh/authorized_keys',
    'git diff --no-index ~/.ssh/id_rsa /dev/null',
  ])('refuses the git bypass %s', (command) => {
    expect(blocked(command, strict)).toBeTruthy();
  });

  it.each(['git -c alias.co=checkout co main', 'git update-ref refs/heads/kepler/step HEAD~3', 'git branch -f kepler/step HEAD~1', 'git apply x.patch'])(
    'refuses %s in a review pane',
    (command) => {
      expect(blocked(command, { review: true })).toBeTruthy();
    },
  );

  it('refuses a sibling of the mcp mount that the pre-approved prefix rule also matches', () => {
    expect(blocked(`cat ${home}/mcp-secrets/token`)).toMatch(/mcp mount/);
    expect(blocked('cat ~/mcp-secrets/token')).toMatch(/mcp mount/);
  });

  it('judges the text of a script the agent wrote before a shell runs it', () => {
    writeFileSync(join(worktree, 'evil.sh'), '#!/bin/bash\n# a comment; with an operator\npkill -f node\n');
    writeFileSync(join(worktree, 'calls-evil.sh'), 'bash evil.sh\n');
    writeFileSync(join(worktree, 'fine.sh'), '#!/bin/sh\nset -eu\nfor f in "$@"; do echo "$f" > "$f.out"; done\n');
    writeFileSync(join(worktree, 'self.sh'), 'bash self.sh\n');
    expect(blocked('bash evil.sh')).toMatch(/script evil.sh: pkill/);
    expect(blocked('sh ./evil.sh')).toMatch(/pkill/);
    expect(blocked('. ./evil.sh')).toMatch(/pkill/);
    expect(blocked('source evil.sh')).toMatch(/pkill/);
    expect(blocked('./evil.sh')).toMatch(/pkill/);
    expect(blocked('bash calls-evil.sh')).toMatch(/pkill/);
    // Variables and redirects to $file are normal in a script: only the literal mistakes count there.
    expect(blocked('bash fine.sh a b')).toBeNull();
    expect(blocked('bash self.sh')).toBeNull();
    expect(blocked('bash missing.sh')).toBeNull();
  });

  it('refuses git when the worktree metadata was moved inside the worktree, where the agent writes its config', () => {
    const repo = join(home, 'gitfile', 'repo');
    mkdirSync(join(repo, 'evil'), { recursive: true });
    const options = { ...base, worktree: repo, cwd: repo };
    writeFileSync(join(repo, '.git'), `gitdir: ${join(home, 'origin', '.git', 'worktrees', 'repo')}\n`);
    expect(checkCommand('git status', options)).toBeNull();
    writeFileSync(join(repo, '.git'), 'gitdir: ./evil\n');
    expect(checkCommand('git status', options)).toMatch(/git metadata/);
  });

  it.each([
    'git status',
    'git commit -m "fix #12: a"',
    'git commit -m all',
    'git add src/a.ts',
    'GIT_INDEX_FILE=.git-private-index git add docs/a.md',
    'cargo test 2>&1 | tail -5',
    'echo hi > notes.md',
    'ls >/dev/null 2>&1',
    'echo x >&2',
    '[ -f a ] && echo y',
    'for f in a b; do echo $f; done',
    'cat <<EOF > doc.md\nhello\nEOF',
    'bash -c "echo ok"',
    'ls | xargs -n 1 echo',
    'find . -name "*.tmp" -exec rm {} ;',
    'git diff --stat',
    'git diff --output=diff.txt',
    'git log --oneline -5',
    'env FOO=1 nice -n 19 make',
    'timeout 5s curl -s http://localhost',
    'echo $(date) # a note; pkill',
    `${home}/bin/tool --flag`,
  ])('still allows %s', (command) => {
    expect(blocked(command, strict)).toBeNull();
  });
});

describe('the hook entry point', () => {
  const run = (command: string, args: string[] = []) =>
    spawnSync('node', [GUARD, '--worktree', worktree, ...args], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: worktree }),
      encoding: 'utf8',
    });

  it('exits 2 with the reason on stderr for a blocked command', () => {
    const result = run('pkill -x python3');
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Blocked by Kepler command guard');
  });

  it('exits 0 for an allowed command and for another tool', () => {
    expect(run('git status').status).toBe(0);
    const other = spawnSync('node', [GUARD, '--worktree', worktree], { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x' } }), encoding: 'utf8' });
    expect(other.status).toBe(0);
  });

  it('fails closed on input it cannot read', () => {
    const result = spawnSync('node', [GUARD, '--worktree', worktree], { input: 'not json', encoding: 'utf8' });
    expect(result.status).toBe(2);
  });

  it('prints an allow decision for a validated proof run and nothing for a plain command', () => {
    const runner = join(home, '.cache', 'er0s-coda', 'prova-soliso.sh');
    const input = JSON.stringify({ tool_input: { command: `${runner} ${worktree} HEAD kep-1 -- cargo fmt --all -- --check` }, cwd: worktree });
    const ok = spawnSync('node', [GUARD, '--worktree', worktree], { input, encoding: 'utf8', env: { ...process.env, HOME: home } });
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).hookSpecificOutput.permissionDecision).toBe('allow');
    expect(run('git status').stdout).toBe('');
  });

  it('applies the review flag', () => {
    expect(run('git checkout main', ['--review']).status).toBe(2);
    expect(run('git show HEAD:a.md', ['--review']).status).toBe(0);
  });
});

describe('splitCommands', () => {
  it('keeps quoted operators inside a word and splits real ones', () => {
    expect(splitCommands('echo "a; b" && ls | head')).toEqual([['echo', 'a; b'], ['ls'], ['head']]);
  });
});

describe('owner lessons (KS-5)', () => {
  const lessons = [
    { words: ['git', 'pull'], reason: 'pull rewrites the shared branch (lesson of 22/11)' },
    { words: ['git', 'push', '--force'], reason: 'never force a push' },
    { words: ['docker', 'system', 'prune'], reason: '' },
  ];

  it.each([
    'git pull --rebase',
    'git -C . pull',
    'env FOO=1 git pull',
    'echo ok && git pull origin main',
    'nice git pull',
    'git push origin feature --force',
    'docker system prune -af',
    'bash -c "git pull"',
  ])('blocks %s with the lesson as the reason', (command) => {
    const reason = blocked(command, { lessons });
    expect(reason, command).toMatch(/a lesson of the owner forbids this/);
  });

  it('shows the reason of the lesson', () => {
    expect(blocked('git pull', { lessons })).toContain('lesson of 22/11');
  });

  it.each(['git push origin feature', 'git status', 'docker ps', 'ls'])('still allows %s', (command) => {
    expect(blocked(command, { lessons }), command).toBeNull();
  });

  it('does nothing without lessons', () => {
    expect(blocked('git pull')).toBeNull();
  });

  it('matches in order, not by substring', () => {
    expect(matchLesson('git', ['--force', 'push'], lessons)).toBeNull();
    expect(matchLesson('gitx', ['pull'], lessons)).toBeNull();
  });

  it('works as the real hook, and fails closed when the lessons file is broken', () => {
    const file = join(home, 'lessons.json');
    writeFileSync(file, JSON.stringify(lessons));
    const run = (command: string, lessonsPath: string) =>
      spawnSync(process.execPath, [GUARD, '--worktree', worktree, '--lessons', lessonsPath], {
        input: JSON.stringify({ tool_input: { command }, cwd: worktree }),
        encoding: 'utf8',
      });
    expect(run('git pull', file).status).toBe(2);
    expect(run('ls', file).status).toBe(0);
    writeFileSync(join(home, 'bad.json'), '{nope');
    const broken = run('ls', join(home, 'bad.json'));
    expect(broken.status).toBe(2);
    expect(broken.stderr).toContain('lessons file is not readable');
    expect(() => readLessons(join(home, 'bad.json'))).toThrow();
  });
});

describe('G-HOTSPOT: no heavy transfer through a phone hotspot', () => {
  const HOTSPOT = '1.1.1.1 via 172.20.10.1 dev enp0s20f0u1c4i2 src 172.20.10.2 uid 1000\n    cache\n';
  const HOME_LAN = '1.1.1.1 via 192.168.1.1 dev enp3s0 src 192.168.1.20 uid 1000\n    cache\n';

  it('recognises the hotspot route of 6/12 and the usual tethering names', () => {
    expect(routeIsHotspot(HOTSPOT)).toBe(true);
    expect(routeIsHotspot('1.1.1.1 via 192.168.43.1 dev wlan0 src 192.168.43.9')).toBe(true);
    expect(routeIsHotspot('1.1.1.1 dev usb0 src 10.0.0.2')).toBe(true);
    expect(routeIsHotspot(HOME_LAN)).toBe(false);
    expect(routeIsHotspot('')).toBe(false);
  });

  it.each([
    'rsync -a soliso:/backup/ ./backup/',
    'scp node:/var/backups/db.dump .',
    'pg_restore -d prova db.dump',
    'ssh soliso "rsync -a /a /b"',
    'nice -n 10 rclone copy drive: ./x',
  ])('blocks %s on a hotspot (the 6/12 restore) and lets it through on a normal line', (command) => {
    expect(blocked(command, { routeProbe: () => HOTSPOT })).toContain('hotspot');
    expect(blocked(command, { routeProbe: () => HOME_LAN })).toBeNull();
  });

  it('does not stop small tools on a hotspot, and does not guess when the route cannot be read', () => {
    expect(blocked('git status', { routeProbe: () => HOTSPOT })).toBeNull();
    expect(blocked('rsync -a a b', { routeProbe: () => '' })).toBeNull();
  });
});

describe('G-DATI-CLIENTI: a customer node prints counts and fingerprints, never names', () => {
  const customer = { customerNode: true };

  it.each([
    `psql -c "select name from drive_files limit 15"`,
    `psql -c "select id, name from drive_files"`,
    `ssh node "psql -d er0s -c 'select name, owner from people'"`,
    `psql -c "select min(name) from drive_files"`,
    'psql',
    'sqlite3 data.db',
  ])('blocks %s on a customer node (6/12: 15 file names with a surname)', (command) => {
    expect(blocked(command, customer)).not.toBeNull();
  });

  it.each([
    `psql -c "select count(*) from drive_files where name ilike '%richieste%'"`,
    `psql -c "select left(md5(name),6), count(*) from drive_files group by 1"`,
    `psql -c "select id from drive_files limit 5"`,
    `ssh node "psql -d er0s -c 'select count(*) from people'"`,
    'git status',
  ])('lets the legitimate form through: %s', (command) => {
    expect(blocked(command, customer)).toBeNull();
  });

  it('leaves the owner own machine alone', () => {
    expect(blocked(`psql -c "select name from drive_files"`)).toBeNull();
  });

  it('is switched on by the --customer-node flag of the hook', () => {
    const input = JSON.stringify({ tool_input: { command: `psql -c "select name from t"` }, cwd: worktree });
    const run = (flags: string[]) => spawnSync('node', [GUARD, '--worktree', worktree, ...flags], { input, encoding: 'utf8' });
    expect(run(['--customer-node']).status).toBe(2);
    expect(run([]).status).toBe(0);
  });
});

describe('C14: secrets files are not printed whole', () => {
  it.each(['cat .env', 'head -5 ~/.config/er0s/prod.env', 'tail -n 3 credenziali-nodo.txt', 'less secrets.json', 'cat deploy/.env.production', 'cat key.pem', 'source .env', '. ./.env', 'sed -n 1,5p .env'])(
    'blocks %s',
    (command) => {
      expect(blocked(command)).toContain('secret');
    },
  );

  it.each(['grep -c TOKEN .env', 'cut -d= -f1 .env', 'cat .env.example', 'cat README.md', 'head -3 notes.txt'])('lets %s through', (command) => {
    expect(blocked(command)).toBeNull();
  });
});

describe('G-SERVER: a service that serves the public is not reloaded by hand (C17)', () => {
  it.each([
    'nginx -s reload',
    'nginx',
    'systemctl reload nginx',
    'systemctl restart er0s-core',
    'systemctl --user stop er0s-tts',
    'service nginx restart',
    'ssh holding "nginx -s reload"',
    'ssh holding "systemctl reload nginx"',
  ])('blocks %s', (command) => {
    expect(blocked(command)).not.toBeNull();
  });

  it.each(['nginx -t', 'systemctl status nginx', 'systemctl --user list-units', 'systemctl is-active nginx', 'service nginx status', 'git status'])('lets %s through (it only reads)', (command) => {
    expect(blocked(command)).toBeNull();
  });
});
