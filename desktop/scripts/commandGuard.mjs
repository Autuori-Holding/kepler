#!/usr/bin/env node
// C-KILL: PreToolUse(Bash) filter for the Claude panes Kepler launches.
// Kepler copies this file next to the pane's protected settings (outside the worktree) and registers it as a hook.
// It guards against the mistakes agents made (killing processes by name, deleting outside the worktree, switching
// branches in a review pane). It also closes the bypasses found by the cold review of 6/12 (command names built at
// run time, shells fed from a pipe, scripts written by the agent, redirects outside the worktree, git aliases and
// config). It is still not a sandbox: an interpreter such as
// python3 or node runs whatever it is given, so the real boundary stays the worktree and a separate Unix user.
// Usage as a hook: node commandGuard.mjs --worktree <dir> [--review] [--remote-heavy] [--customer-node] [--mcp-root <dir>] [--lessons <file>]
// --lessons names a JSON file [{ "words": ["git", "pull"], "reason": "..." }] taken from the owner's rules (KS-5):
// a command that starts with those words, in that order, is blocked with the lesson as the reason.
// Reads the hook JSON on stdin; exit 2 plus a reason on stderr blocks the command.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const OPERATORS = new Set([';', '&&', '||', '|', '&', '(', ')', '{', '}', '\n']);
const WRAPPERS = new Set(['nice', 'ionice', 'nohup', 'time', 'env', 'command', 'exec', 'timeout', 'stdbuf', 'setsid', 'builtin']);
// Options of a wrapper that take the next word as their value: without them `env -C /tmp pkill x` read /tmp as the command.
const WRAPPER_VALUE_OPTS = {
  env: ['-u', '-C', '--unset', '--chdir'],
  exec: ['-a'],
  nice: ['-n', '--adjustment'],
  ionice: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid'],
  timeout: ['-s', '-k', '--signal', '--kill-after'],
  stdbuf: ['-i', '-o', '-e', '--input', '--output', '--error'],
  time: ['-f', '-o', '--format', '--output'],
};
// Reserved words that run the command after them: `if pkill x; then ...` or `! pkill x` still run pkill.
const KEYWORDS = new Set(['!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', 'coproc']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash']);
const SHELL_VALUE_OPTS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const XARGS_VALUE_OPTS = new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-lines', '--max-procs', '--max-chars', '--process-slot-var']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const DELETERS = new Set(['rm', 'unlink', 'shred', 'rmdir']);
const SAFE_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);
const MAX_SCRIPT_BYTES = 256 * 1024;
const ROOT_TOOLS = new Set(['sudo', 'doas', 'su', 'pkexec', 'ufw', 'iptables', 'ip6tables', 'nft', 'nftables']);
// G-SERVER (29/11 03:41, 28/11): `ufw reload` took two sites down for six hours and an nginx prefix opened auth/login. A
// service that serves the public is not reloaded, restarted or stopped by an agent: it goes through the dry-run script.
const SERVICE_TOOLS = new Set(['nginx', 'service']);
const SERVICE_ACTIONS = new Set(['reload', 'restart', 'stop', 'disable', 'mask', 'kill', 'try-restart', 'reload-or-restart']);
const KILL_BY_NAME = new Set(['pkill', 'killall', 'killall5']);
// G-HOTSPOT (6/12 16:45): a 3.7 GB restore ran from the PC while its route went through the phone's hotspot and used
// 1.8 GB of mobile data. Tools that move big data stop when the route to the internet is a hotspot.
const TRANSFER_TOOLS = new Set(['scp', 'rsync', 'sftp', 'rclone', 'pg_dump', 'pg_dumpall', 'pg_restore', 'pg_basebackup', 'aria2c']);
// G-DATI-CLIENTI (6/12 13:00, 29/11): on a customer's node only counts and reduced fingerprints are printed, never names.
// A SQL client run on that node must aggregate (count, md5, sum...) or select only ids; a plain `select name` prints people.
const SQL_CLIENTS = new Set(['psql', 'sqlite3', 'mysql', 'mariadb', 'mongosh', 'redis-cli']);
const SQL_SAFE_COLUMN = /^(?:\d+$|count\(|left\(md5\(|md5\(|sum\(|avg\(|\*\s*\)|id\b|\w*_id\b|uuid\b|count\b)/i;
// Files that hold secrets: reading one whole prints every secret in it (23/11 password in a log, 15/11 token file).
const SECRET_FILE = /(?:^|\/)(?:[\w.-]*\.env(?:\.[\w.-]+)?|[\w.-]*\.pass|credenziali[\w.-]*|secrets?[\w.-]*|\.secrets|id_(?:rsa|ed25519|ecdsa)|[\w.-]*\.pem|[\w.-]*\.key|\.netrc|\.pgpass)$/i;
const PRINT_TOOLS = new Set(['cat', 'head', 'tail', 'less', 'more', 'tac', 'nl', 'bat', 'strings', 'xxd', 'od', 'sed', 'awk']);
const HEAVY_TOOLS = new Set(['cargo', 'rustc', 'rustfmt', 'clippy-driver', 'tsc', 'vitest', 'eslint', 'next']);
const HEAVY_SCRIPTS = new Set(['gate.sh', 'test-db.sh', 'prova-mirata.sh']);
const REVIEW_BLOCKED_GIT = new Set([
  'checkout', 'switch', 'reset', 'restore', 'stash', 'clean', 'rebase', 'merge', 'pull', 'cherry-pick', 'revert',
  'update-ref', 'read-tree', 'checkout-index', 'am', 'apply', 'bisect', 'worktree',
]);
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);
// Git settings that run a program, rename a command or redirect a push: through `git -c` or `git config` they turned
// a plain `git status` or `git push origin` into anything (alias.x=!cmd, core.fsmonitor, remote.origin.push=HEAD:main).
const DANGEROUS_GIT_CONFIG =
  /^(?:alias\.|include\.|includeif\.|url\.|credential\.|filter\.|push\.|remote\.[^=]*\.(?:push|pushurl|url|receivepack|uploadpack|mirror)(?:=|$)|core\.(?:hookspath|fsmonitor|sshcommand|pager|editor|askpass|gitproxy|worktree|attributesfile|excludesfile)(?:=|$)|diff\.[^=]*\.(?:command|textconv)(?:=|$)|diff\.external(?:=|$)|merge\.[^=]*\.driver(?:=|$)|sequence\.editor(?:=|$)|gpg\.[^=]*program(?:=|$)|pager\.|instaweb\.|uploadpack\.|receive\.)/i;
// Environment variables that point git at another config, directory or program. GIT_INDEX_FILE stays allowed: a
// private index per commit is the er0s rule (C-INDICE-PRIVATO).
const GIT_ENV = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|CONFIG\w*|EXEC_PATH|SSH\w*|EDITOR|SEQUENCE_EDITOR|PAGER|EXTERNAL_DIFF|ASKPASS|PROXY_COMMAND|TEMPLATE_DIR|NAMESPACE)=/;
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const READ_TOOLS = new Set(['ls', 'cat', 'head']);
const PROOF_LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;
const MAX_DEPTH = 6;

/**
 * True when the output of `ip route get 1.1.1.1` shows a phone hotspot: an iOS or Android tethering subnet, or a USB
 * network card (`enp0s20f0u1c4i2` carries `u<port>`; usb0, rndis, wwan and ppp are the other tethering names).
 */
export function routeIsHotspot(routeText) {
  const line = String(routeText).split('\n').find((l) => /\bdev\s+\S+/.test(l)) ?? '';
  const dev = /\bdev\s+(\S+)/.exec(line)?.[1] ?? '';
  const addresses = [/\bvia\s+(\S+)/.exec(line)?.[1], /\bsrc\s+(\S+)/.exec(line)?.[1]].filter(Boolean);
  if (addresses.some((a) => /^172\.20\.10\./.test(a) || /^192\.168\.(?:43|42)\./.test(a))) return true;
  return /^en[a-z0-9]*u\d/.test(dev) || /^(?:usb|rndis|wwan|ppp)/.test(dev);
}

/** Output of `ip route get 1.1.1.1`, or '' when it cannot be read (a node without `ip` is not blocked by a guess). */
function probeRoute() {
  try {
    return execFileSync('ip', ['route', 'get', '1.1.1.1'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
  } catch {
    return '';
  }
}

function checkTransfer(cmd, ctx) {
  const probe = ctx.routeProbe ?? probeRoute;
  if (!routeIsHotspot(probe())) return null;
  return `${cmd} moves big data and the route to the internet goes through a phone hotspot (ip route get 1.1.1.1): it used 1.8 GB of mobile data on 6/12. Run backups and copies from soliso or between the servers, never through this PC on a hotspot.`;
}

/**
 * Splits a command line into simple commands (arrays of words), honoring quotes, comments and shell operators.
 * Output redirect targets are kept apart from the words: each array carries them in a non-enumerable `redirects`.
 */
export function splitCommands(text) {
  const commands = [];
  let words = [];
  let redirects = [];
  let word = '';
  let started = false;
  let quote = '';
  // '>' when the next word is an output target, '<' when it is an input file or a here-document word.
  let pending = '';
  const endWord = () => {
    if (started) {
      if (pending === '>') redirects.push(word);
      else if (pending !== '<') words.push(word);
      pending = '';
    }
    word = '';
    started = false;
  };
  const endCommand = () => {
    endWord();
    pending = '';
    if (words.length || redirects.length) {
      Object.defineProperty(words, 'redirects', { value: redirects, enumerable: false });
      commands.push(words);
    }
    words = [];
    redirects = [];
  };
  const keepGroup = (i) => {
    // Keep `$(...)`, `<(...)` and `>(...)` inside their word; their content is checked separately.
    let depth = 0;
    let j = i;
    for (; j < text.length; j += 1) {
      if (text[j] === '(') depth += 1;
      if (text[j] === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    word += text.slice(i, j + 1);
    started = true;
    return j;
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      else word += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = '';
      else if (ch === '\\' && i + 1 < text.length) word += text[++i];
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === '\\' && i + 1 < text.length) {
      word += text[++i];
      started = true;
    } else if (ch === '#' && !started) {
      // A comment runs to the end of the line, as in bash.
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if ((ch === '$' || ch === '<' || ch === '>') && text[i + 1] === '(') {
      i = keepGroup(i);
    } else if (ch === '>' || ch === '<' || (ch === '&' && text[i + 1] === '>')) {
      // A word made only of digits right before the operator is its file descriptor (2>file).
      if (started && /^\d+$/.test(word)) {
        word = '';
        started = false;
      } else {
        endWord();
      }
      if (ch === '<') {
        if (text[i + 1] === '&') {
          i += 1;
          while (/[\d-]/.test(text[i + 1] ?? '')) i += 1;
          continue;
        }
        while (text[i + 1] === '<') i += 1;
        pending = '<';
        continue;
      }
      if (ch === '&') i += 1;
      if (text[i + 1] === '>' || text[i + 1] === '|') i += 1;
      if (text[i + 1] === '&') {
        i += 1;
        if (/[\d-]/.test(text[i + 1] ?? '')) {
          // 2>&1, >&2, >&-: a descriptor copy, no file.
          while (/[\d-]/.test(text[i + 1] ?? '')) i += 1;
          continue;
        }
      }
      pending = '>';
    } else if (/\s/.test(ch) && ch !== '\n') {
      endWord();
    } else if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      if ((ch === '{' || ch === '}') && (started || word)) {
        word += ch;
        continue;
      }
      endCommand();
    } else {
      word += ch;
      started = true;
    }
  }
  endCommand();
  return commands;
}

/** Contents of every `$(...)` and backtick substitution in the text, so they are judged as commands too. */
export function substitutions(text) {
  const found = [];
  for (let i = 0; i < text.length; i += 1) {
    if ((text[i] === '$' || text[i] === '<' || text[i] === '>') && text[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < text.length; j += 1) {
        if (text[j] === '(') depth += 1;
        if (text[j] === ')') {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      found.push(text.slice(i + 2, j));
    } else if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i) {
        found.push(text.slice(i + 1, end));
        i = end;
      }
    }
  }
  return found;
}

function stripPrefix(words) {
  let rest = words;
  while (rest.length) {
    const head = rest[0];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || KEYWORDS.has(head)) {
      rest = rest.slice(1);
    } else if (WRAPPERS.has(basename(head))) {
      const wrapper = basename(head);
      const valueOpts = WRAPPER_VALUE_OPTS[wrapper] ?? [];
      rest = rest.slice(1);
      while (rest.length && (rest[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]))) {
        const flag = rest[0];
        // env -S 'cmd args' / --split-string=...: the value is itself a command line.
        if (wrapper === 'env' && (flag === '-S' || flag === '--split-string' || flag.startsWith('-S') || flag.startsWith('--split-string='))) {
          const value = flag === '-S' || flag === '--split-string' ? (rest[1] ?? '') : flag.replace(/^(-S|--split-string=)/, '');
          rest = [...value.split(/\s+/).filter(Boolean), ...rest.slice(flag === '-S' || flag === '--split-string' ? 2 : 1)];
          break;
        }
        if (flag === '--') {
          rest = rest.slice(1);
          break;
        }
        const takesValue = (valueOpts.includes(flag) || ['-n', '-c', '-s', '-k', '-u'].includes(flag)) && rest.length > 1;
        rest = rest.slice(takesValue ? 2 : 1);
      }
      if (wrapper === 'timeout' && rest.length && /^\d+(\.\d+)?[smhd]?$/.test(rest[0])) rest = rest.slice(1);
    } else {
      break;
    }
  }
  return rest;
}

function realPath(path) {
  let current = resolve(path);
  const tail = [];
  while (!existsSync(current) && dirname(current) !== current) {
    tail.unshift(basename(current));
    current = dirname(current);
  }
  try {
    return join(realpathSync(current), ...tail);
  } catch {
    return resolve(path);
  }
}

function expand(arg, cwd, home) {
  let value = arg;
  if (value === '~' || value.startsWith('~/')) value = home + value.slice(1);
  value = value.replace(/^\$\{?HOME\}?(?=\/|$)/, home);
  if (/[$`]/.test(value)) return null;
  return realPath(resolve(cwd, value));
}

function inside(path, root) {
  return Boolean(root) && (path === root || path.startsWith(root + sep));
}

/** True when a file may be written there: the worktree or a temporary directory. */
function writable(path, ctx) {
  return inside(path, ctx.worktree) || ctx.tmpRoots.some((root) => inside(path, root));
}

/** Output redirects must stay in the worktree, a temporary directory or a device such as /dev/null. */
function checkRedirects(words, ctx) {
  for (const target of words.redirects ?? []) {
    if (SAFE_DEVICES.has(target) || /^\/dev\/fd\/\d+$/.test(target)) continue;
    const path = expand(target, ctx.cwd, ctx.home);
    if (path === null) return `a redirect to a path with a variable or substitution (${target}) cannot be checked: write the path.`;
    if (!writable(path, ctx)) return `a redirect writes outside the worktree (${target}): write files only inside your worktree.`;
  }
  return null;
}

/**
 * Judges the text of a script before a shell runs it: a script the agent wrote is the easiest way around a filter
 * that only reads the command line. A missing file is left to the shell, which fails by itself.
 * Inside a script only the literal mistakes count (pkill, sudo, a push to main, git add -A, rm -r of a written path
 * outside the worktree): the rules about what cannot be checked ($var as a command, a redirect to $file) would refuse
 * 63 of the 73 scripts of er0s, commit.sh included, because a real script is full of variables.
 */
function checkScriptFile(path, ctx, depth) {
  const file = expand(path, ctx.cwd, ctx.home);
  if (file === null) return ctx.lenient ? null : `a script path with a variable or substitution (${path}) cannot be checked: write the path.`;
  const seen = ctx.seen ?? new Set();
  if (seen.has(file)) return null;
  seen.add(file);
  let text;
  try {
    const info = statSync(file);
    if (!info.isFile()) return null;
    if (info.size > MAX_SCRIPT_BYTES) return `script ${path} is too large to be checked.`;
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const reason = checkText(text, { ...ctx, lenient: true, seen }, depth + 1);
  return reason ? `script ${path}: ${reason}` : null;
}

/** First operand of a shell call, the script it runs; '' when the program comes from stdin, a pipe or a here-document. */
function shellScript(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') return args[i + 1] ?? '';
    if (SHELL_VALUE_OPTS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg === '-s' || arg === '-') return '';
    if (arg.startsWith('-') || arg.startsWith('+')) continue;
    return arg;
  }
  return '';
}

/** Shell scripts inside the worktree or a temporary directory run directly (./x.sh): their text is judged too. */
function directScript(name, ctx) {
  if (!name.includes('/')) return '';
  const file = expand(name, ctx.cwd, ctx.home);
  if (file === null || !writable(file, ctx)) return '';
  try {
    if (!statSync(file).isFile()) return '';
    const head = readFileSync(file, 'utf8').slice(0, 200).split('\n')[0];
    if (!head.startsWith('#!') || /^#!.*\b(?:ba|z|da|k|mk|a)?sh\b/.test(head)) return name;
  } catch {
    return '';
  }
  return '';
}

/** True when the worktree's git metadata sits inside the worktree, where the agent can write its config and hooks. */
function gitMetadataInWorktree(ctx) {
  if (!ctx.worktree) return false;
  const dotGit = join(ctx.worktree, '.git');
  try {
    const info = statSync(dotGit);
    if (info.isDirectory()) return true;
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!pointer) return true;
    return inside(realPath(resolve(ctx.worktree, pointer[1].trim())), ctx.worktree);
  } catch {
    return false;
  }
}

function hasGlob(value) {
  return /[*?[]/.test(value);
}

/** Directory a glob target lists: the longest prefix before the first glob character. */
function globBase(value) {
  const cut = value.search(/[*?[]/);
  const prefix = value.slice(0, cut);
  return prefix.endsWith('/') ? prefix : dirname(prefix) || '.';
}

/** Current branch of the checkout at `cwd`, or '' when it cannot be read (then a bare push is refused). */
function currentBranch(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'symbolic-ref', '--short', '-q', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
  } catch {
    return '';
  }
}

function pushToMain(args, branch) {
  if (args.some((a) => a === '--all' || a === '--mirror' || a === '--branches')) return true;
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (PUSH_VALUE_OPTS.has(args[i])) i += 1;
    else if (!args[i].startsWith('-')) positional.push(args[i]);
  }
  const refspecs = positional.slice(1);
  if (!refspecs.length) return branch === 'main' || branch === '';
  for (const raw of refspecs) {
    const spec = raw.replace(/^\+/, '');
    if (/[*?[$`]/.test(spec)) return true;
    let dst = spec.includes(':') ? spec.split(':', 2)[1] : spec;
    if (dst === 'HEAD' || dst === '@') dst = branch;
    if (dst.replace(/^refs\//, '').replace(/^heads\//, '') === 'main') return true;
    if (dst === '' && branch === 'main') return true;
  }
  return false;
}

function splitGit(args) {
  let rest = [...args];
  let dir = '';
  const configs = [];
  const globals = [];
  while (rest.length && rest[0].startsWith('-')) {
    const flag = rest[0];
    globals.push(flag.split('=')[0]);
    if (flag.startsWith('--config-env=')) configs.push(flag.slice('--config-env='.length));
    if (GIT_VALUE_OPTS.has(flag) && rest.length > 1) {
      if (flag === '-C') dir = rest[1];
      if (flag === '-c' || flag === '--config-env') configs.push(rest[1]);
      rest = rest.slice(2);
    } else {
      rest = rest.slice(1);
    }
  }
  return { sub: rest[0] ?? '', opts: rest.slice(1), dir, configs, globals };
}

/** Key and value of a `git config` call that writes a setting, or null when it only reads or lists. */
function gitConfigWrite(opts) {
  const positional = [];
  let writes = false;
  for (let i = 0; i < opts.length; i += 1) {
    const opt = opts[i];
    if (['--file', '-f', '--blob', '--type', '--default', '--comment'].includes(opt)) i += 1;
    else if (['--add', '--replace-all', '--unset', '--unset-all', '--rename-section', '--remove-section'].includes(opt)) writes = true;
    else if (!opt.startsWith('-')) positional.push(opt);
  }
  if (['set', 'unset', 'rename-section', 'remove-section'].includes(positional[0])) return positional[1] ?? '';
  if (positional[0] === 'get' || positional[0] === 'list') return null;
  return writes || positional.length > 1 ? (positional[0] ?? '') : null;
}

/** Path written by `--output=<file>` (or `--output <file>`, `-o <dir>` for format-patch), if any. */
function gitOutputTargets(sub, opts) {
  const targets = [];
  for (let i = 0; i < opts.length; i += 1) {
    if (opts[i].startsWith('--output=')) targets.push(opts[i].slice('--output='.length));
    else if (opts[i] === '--output' || opts[i] === '--output-directory' || (sub === 'format-patch' && opts[i] === '-o')) targets.push(opts[i + 1] ?? '');
    else if (opts[i].startsWith('--output-directory=')) targets.push(opts[i].slice('--output-directory='.length));
  }
  return targets;
}

/** True when `git commit` takes every changed tracked file: -a, --all, a cluster such as -am, or the pathspec `.`. */
function commitTakesAll(opts) {
  for (let i = 0; i < opts.length; i += 1) {
    const opt = opts[i];
    if (opt === '--') return opts.slice(i + 1).some((p) => ['.', ':/', '*', './'].includes(p));
    if (opt === '--all') return true;
    if (['-m', '-F', '-c', '-C', '-t', '--message', '--file', '--template', '--author', '--date', '--fixup', '--squash'].includes(opt)) {
      i += 1;
      continue;
    }
    if (/^-[a-zA-Z]+$/.test(opt)) {
      for (const letter of opt.slice(1)) {
        if (letter === 'a') return true;
        if ('mFcCt'.includes(letter)) break;
      }
      continue;
    }
    if (['.', ':/', '*', './'].includes(opt)) return true;
  }
  return false;
}

function checkGit(args, ctx) {
  const { sub, opts, configs, globals, dir } = splitGit(args);
  if (ctx.lenient) {
    // In a script, git often works on a fixture or a copy (git -C "$tmp", --git-dir=..., cd "$tmp"): only the literal
    // mistakes on this worktree count there, and the setting rules are left to the command line.
    const target = dir ? expand(dir, ctx.cwd, ctx.home) : ctx.cwd;
    if (globals.includes('--git-dir') || globals.includes('--work-tree') || target === null || !inside(target, ctx.worktree)) return null;
    return checkGitMistakes(sub, opts, ctx);
  }
  if (globals.some((g) => ['--git-dir', '--work-tree', '--exec-path'].includes(g))) {
    return 'git --git-dir / --work-tree / --exec-path points git at another repository or program: work in your own checkout.';
  }
  const risky = configs.find((c) => DANGEROUS_GIT_CONFIG.test(c));
  if (risky !== undefined) return `git -c ${risky.split('=')[0]} can run a program or redirect a push: not for agents.`;
  if (gitMetadataInWorktree(ctx)) {
    return 'the git metadata of this worktree is inside the worktree (.git directory or a .git file pointing inside it): its config and hooks could run anything.';
  }
  if (sub === 'config') {
    const key = gitConfigWrite(opts);
    if (key !== null && DANGEROUS_GIT_CONFIG.test(key)) return `git config ${key} can run a program, define an alias or redirect a push: not for agents.`;
  }
  for (const target of gitOutputTargets(sub, opts)) {
    const path = expand(target, ctx.cwd, ctx.home);
    if (!target || path === null || !writable(path, ctx)) return `git ${sub} --output writes outside the worktree (${target}): write files only inside your worktree.`;
  }
  if (sub === 'diff' && opts.includes('--no-index')) {
    for (const target of opts.filter((o) => !o.startsWith('-'))) {
      if (SAFE_DEVICES.has(target)) continue;
      const path = expand(target, ctx.cwd, ctx.home);
      if (path === null || !writable(path, ctx)) return `git diff --no-index reads outside the worktree (${target}).`;
    }
  }
  return checkGitMistakes(sub, opts, ctx);
}

/** The git mistakes agents made: moving the branch in a review, rebasing on pull, adding everything, pushing to main. */
function checkGitMistakes(sub, opts, ctx) {
  if (ctx.review && REVIEW_BLOCKED_GIT.has(sub)) {
    return `git ${sub} in a review pane: a reviewer reads with "git show <rev>:<file>" and never moves the branch (lesson 1/12).`;
  }
  if (ctx.review && sub === 'branch' && opts.some((o) => ['-f', '--force', '-m', '-M', '-c', '-C', '-d', '-D', '--delete', '--move', '--copy'].includes(o))) {
    return 'git branch -f/-m/-d in a review pane moves or removes a branch: a reviewer only reads (lesson 1/12).';
  }
  if (ctx.review && sub === 'symbolic-ref' && opts.filter((o) => !o.startsWith('-')).length > 1) {
    return 'git symbolic-ref with a target in a review pane moves HEAD: a reviewer only reads (lesson 1/12).';
  }
  if (sub === 'pull' && opts.some((o) => o === '--rebase' || o === '-r' || o.startsWith('--rebase='))) {
    return 'git pull --rebase rewrites the local branch; fetch and merge fast-forward only (lesson 30/11).';
  }
  if (sub === 'add' && opts.some((o) => ['-A', '--all', '.', './', ':/', ':', '*', '-u', '--update'].includes(o) || /^-[a-zA-Z]*[Au][a-zA-Z]*$/.test(o))) {
    return 'git add -A / -u / . commits files of other agents; add each file by name (git add <file>).';
  }
  if (sub === 'commit' && commitTakesAll(opts)) {
    return 'git commit -a / . commits every changed file, other agents\' included; add each file by name, then commit.';
  }
  if (sub === 'push' && pushToMain(opts, ctx.branch ?? currentBranch(ctx.cwd))) {
    return 'git push towards main: only the integration queue moves main; push your own work branch and open a pull request.';
  }
  return null;
}

function checkRm(args, ctx) {
  const flags = args.filter((a) => a.startsWith('-') && !a.startsWith('--')).join('');
  const recursive = /[rR]/.test(flags) || args.includes('--recursive');
  const targets = args.filter((a) => !a.startsWith('-'));
  for (const target of targets) {
    if (hasGlob(target) && !recursive) {
      const base = expand(globBase(target), ctx.cwd, ctx.home);
      if (base === null && ctx.lenient) continue;
      if (base === null || !inside(base, ctx.worktree)) return `rm with a glob outside the worktree (${target}): delete only a file you named.`;
    }
    if (!recursive) continue;
    const path = expand(hasGlob(target) ? globBase(target) : target, ctx.cwd, ctx.home);
    if (path === null && ctx.lenient) continue;
    if (path === null) return `rm -r on a path with a variable or substitution (${target}) cannot be checked: write the path.`;
    if (!inside(path, ctx.worktree) || (path === ctx.worktree && !hasGlob(target))) {
      return `rm -r outside the worktree (${target}): it deleted the whole home on 30/11.`;
    }
  }
  return null;
}

function checkFind(args, ctx, depth) {
  let deletes = args.includes('-delete');
  for (let i = 0; i < args.length; i += 1) {
    if (!FIND_EXEC.has(args[i])) continue;
    const end = args.findIndex((a, j) => j > i && (a === ';' || a === '+'));
    const run = args.slice(i + 1, end < 0 ? args.length : end);
    if (!run.length) continue;
    const name = basename(stripPrefix(run)[0] ?? '');
    if (DELETERS.has(name) || SHELLS.has(name)) deletes = true;
    // The command find runs is judged like any other: find / -exec pkill node ; is still pkill.
    const reason = checkSimple(run, ctx, depth + 1);
    if (reason) return reason;
  }
  if (!deletes) return null;
  const roots = [];
  for (const arg of args) {
    if (arg.startsWith('-') || arg === '!' || arg === '(') break;
    roots.push(arg);
  }
  for (const root of roots.length ? roots : ['.']) {
    const path = expand(root, ctx.cwd, ctx.home);
    if (path === null && ctx.lenient) continue;
    if (path === null || !inside(path, ctx.worktree)) return `find that deletes outside the worktree (${root}).`;
  }
  return null;
}

function checkReadTool(cmd, args, ctx) {
  // `head -n 5 file`: the number after -n or -c is an option value, not a path.
  const targets = args.filter((a, i) => !a.startsWith('-') && !(i > 0 && ['-n', '-c'].includes(args[i - 1])));
  if (!ctx.mcpRoot || !targets.length) return null;
  const resolved = targets.map((t) => expand(hasGlob(t) ? globBase(t) : t, ctx.cwd, ctx.home));
  // A sibling such as ~/mcp-secrets also matches the pre-approved prefix rule `Bash(cat ~/mcp:*)`, so it counts.
  const mcpPrefix = join(ctx.home, 'mcp');
  const touches = (arg, i) => /(^|\/)mcp(\/|$)/.test(arg) || (resolved[i] !== null && resolved[i].startsWith(mcpPrefix));
  if (!targets.some(touches)) return null;
  if (resolved.some((p) => p === null || !inside(p, ctx.mcpRoot))) {
    return `${cmd} on the mcp mount must list only paths inside ${ctx.mcpRoot}.`;
  }
  return null;
}

function checkKill(args, lenient = false) {
  const hint = 'kill only with a PID read from ps or from the PID file of your own start: kill <pid> or kill $(cat file.pid).';
  let rest = [...args];
  if (rest[0] === '-s' && rest.length > 1) rest = rest.slice(2);
  else if (/^-(\d+|[A-Za-z]+)$/.test(rest[0] ?? '')) rest = rest.slice(1);
  if (!rest.length) return hint;
  // In a script a PID usually sits in a variable saved at start ($pid, ${pid}); on the command line it is written.
  const pidOk = (a) =>
    (/^\d+$/.test(a) && Number(a) > 1) || /^\$\(cat\s+[^)|;&\s]+\)$/.test(a) || (lenient && /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(a));
  return rest.every(pidOk) ? null : hint;
}

// The only commands prova-soliso.sh may run on soliso, matched against the whole inner string: no shell
// operator, substitution, pipe or redirect can sit in any of these forms (the single `&&` is part of the console form).
const PACKAGE = '[a-z][a-z0-9_-]{0,63}';
const PROOF_COMMANDS = [
  /^cargo fmt --all -- --check$/,
  new RegExp(`^cargo clippy --locked(?: --workspace| --all-targets| --all-features| (?:-p|--package) ${PACKAGE})* -- -D warnings$`),
  new RegExp(`^scripts/test-db\\.sh(?: --locked)? -p ${PACKAGE}(?: --test [a-z][a-z0-9_]{0,63})?(?: --no-fail-fast)?$`),
  /^cd ui && \.\/node_modules\/\.bin\/tsc --noEmit$/,
  /^cd ui && \.\/node_modules\/\.bin\/eslint src\/$/,
  /^cd ui && bun test(?: [A-Za-z0-9_][A-Za-z0-9_./-]*)?$/,
];
const PROOF_RUNNER_LINE = /^(\S+) (\S+) (\S+) (\S+) -- (.+)$/;
const PROOF_CHECKOUT = /^[A-Za-z0-9_./~-]+$/;
// No shell metacharacter anywhere before ` -- `: runner, checkout, revision and label are plain words.
const SHELL_META = /[;&|$`<>(){}\\'"*?[\]!#]/;
const PROOF_ALLOWED_TEXT =
  'allowed on soliso: "cargo fmt --all -- --check", "cargo clippy --locked [-p <crate>] -- -D warnings", ' +
  '"scripts/test-db.sh [--locked] -p <crate> [--test <name>]", and in single quotes \'cd ui && ./node_modules/.bin/tsc --noEmit\', ' +
  '\'cd ui && ./node_modules/.bin/eslint src/\', \'cd ui && bun test [path]\'.';

/** True when a command of the line (after env and nice-style wrappers) is a script called prova-soliso.sh. */
function namesProofRunner(text) {
  return splitCommands(text).some((words) => basename(stripPrefix(words)[0] ?? '') === 'prova-soliso.sh');
}

/**
 * Judges a command line that names prova-soliso.sh. It must be exactly
 * `<home>/.cache/er0s-coda/prova-soliso.sh <worktree> <HEAD|sha> <label> -- <one allowed command>`, alone on the line.
 * Returns { block } or { allow }; the allow decision lets the hook approve it without a generic permission rule.
 */
function judgeProofRunner(text, ctx) {
  const line = PROOF_RUNNER_LINE.exec(text.trim());
  if (!line) return { block: `prova-soliso.sh <worktree> HEAD <label> -- <command>, alone on the line, with no pipe, redirect or chained command. ${PROOF_ALLOWED_TEXT}` };
  const [, runner, checkout, revision, label, inner] = line;
  if (SHELL_META.test(`${runner} ${checkout} ${revision} ${label}`)) {
    return { block: 'prova-soliso.sh: no shell character (; & | $ ` < > ( ) { } \\ quotes * ? [ ] ! #) before the -- of the command.' };
  }
  if (!PROOF_CHECKOUT.test(checkout)) return { block: 'prova-soliso.sh checkout: only letters, digits and _ . / ~ - are allowed in the path.' };
  const wanted = join(ctx.home, '.cache', 'er0s-coda', 'prova-soliso.sh');
  if (expand(runner, ctx.cwd, ctx.home) !== wanted) return { block: `only ${wanted} runs proofs: a script inside the worktree can be rewritten by the agent.` };
  const path = expand(checkout, ctx.cwd, ctx.home);
  if (path === null || !inside(path, ctx.worktree)) return { block: 'prova-soliso.sh runs only a checkout inside your own worktree.' };
  if (revision !== 'HEAD' && !/^[0-9a-f]{7,40}$/.test(revision)) return { block: 'prova-soliso.sh revision: HEAD or a commit hash.' };
  if (!PROOF_LABEL.test(label)) return { block: 'prova-soliso.sh label: letters, digits, dot, dash; at most 48 characters.' };
  // The `cd ui && <tool>` forms travel as one single-quoted argument. Unquoted, the local shell splits the line at
  // `&&` and runs `./node_modules/.bin/tsc` or `bun test` on the PC, from a worktree the agent can write, with the
  // approval this guard gives (cold review 6/12).
  let command = inner.trim();
  const quoted = command.length > 1 && command.startsWith("'") && command.endsWith("'");
  if (quoted) command = command.slice(1, -1);
  if (!quoted && command.includes('&&')) {
    return { block: `prova-soliso.sh: put the cd ui form in single quotes, -- 'cd ui && <tool>': unquoted, the && runs the second command on the PC. ${PROOF_ALLOWED_TEXT}` };
  }
  if (!PROOF_COMMANDS.some((pattern) => pattern.test(command))) {
    return { block: `command not allowed on soliso: ${command.slice(0, 80)}. ${PROOF_ALLOWED_TEXT}` };
  }
  if (/(^|\/)\.\.(\/|$)/.test(command)) return { block: 'command not allowed on soliso: no .. in a path of a proof command.' };
  if (splitCommands(text).length !== 1) return { block: 'prova-soliso.sh must be the only command on the line.' };
  return { allow: 'proof command on soliso within the fixed list' };
}

/**
 * Splits a `select` list into its top-level expressions (commas inside parentheses do not split).
 * Returns null when the text has no select.
 */
function selectColumns(sql) {
  const match = /\bselect\b([\s\S]*?)(?:\bfrom\b|;|$)/i.exec(sql);
  if (!match) return null;
  const columns = [];
  let depth = 0;
  let current = '';
  for (const ch of match[1]) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      columns.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  columns.push(current.trim());
  return columns.filter(Boolean);
}

/** On a customer's node a query may only print counts, hashes, sums and ids. */
function checkCustomerQuery(cmd, args, ctx) {
  const text = args.join(' ');
  const columns = selectColumns(text);
  if (columns === null) {
    // A client with no select in sight (interactive, a file, a backslash command) can print anything.
    if (args.length && args.every((a) => /^--?(?:version|help|V|\?)$/.test(a))) return null;
    return `${cmd} on a customer node: write the query on the line with count(*) or left(md5(col),6), so the guard can read it.`;
  }
  const unsafe = columns.filter((c) => !SQL_SAFE_COLUMN.test(c.replace(/\s+as\s+\w+$/i, '')));
  if (unsafe.length) {
    return `${cmd} on a customer node would print ${unsafe[0].slice(0, 40)}: print only count(*), left(md5(col),6) or ids, never names (lessons 29/11, 6/12).`;
  }
  return null;
}

function checkSecretRead(cmd, args, ctx) {
  const targets = args.filter((a) => !a.startsWith('-') && !/^\d+$/.test(a));
  for (const target of targets) {
    if (!SECRET_FILE.test(target.replace(/\/+$/, '')) || /\.(?:example|sample|template|dist)$/i.test(target)) continue;
    // Counting or listing only the variable names does not print a value.
    if (cmd === 'sed' || cmd === 'awk') return `${cmd} on ${target} can print its secrets: use grep -c or cut -d= -f1 to see only the names.`;
    return `${cmd} on ${target} prints every secret it holds: use grep -c or cut -d= -f1 to see only the names (lessons 23/11, 15/11).`;
  }
  return null;
}

function checkHeavy(cmd, args, ctx) {
  if (!ctx.remoteHeavy) return null;
  const script = basename(cmd);
  const bun = script === 'bun' && ['test', 'build'].includes(args[0]);
  const npx = ['npx', 'pnpm', 'npm'].includes(script) && args.some((a) => HEAVY_TOOLS.has(a) || a === 'test');
  if (HEAVY_TOOLS.has(script) || HEAVY_SCRIPTS.has(script) || bun || npx) {
    return `${script} does not compile on the PC for this vertical: run it on soliso with ~/.cache/er0s-coda/prova-soliso.sh <worktree> HEAD <label> -- <command>.`;
  }
  return null;
}

/**
 * A lesson rule matches a simple command when its first word is the command name and every other word of the rule
 * appears among the arguments in the same order (so `git push --force` also matches `git push origin --force`).
 */
export function matchLesson(cmd, args, lessons) {
  for (const lesson of lessons) {
    const [first, ...rest] = lesson.words;
    if (first !== cmd) continue;
    let at = 0;
    for (const arg of args) if (at < rest.length && arg === rest[at]) at += 1;
    if (at === rest.length) return lesson;
  }
  return null;
}

/** Reads and validates a lessons file; throws when it cannot be trusted, so the hook fails closed. */
export function readLessons(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('lessons file is not a list');
  return parsed.map((l) => {
    if (!l || !Array.isArray(l.words) || l.words.length === 0 || !l.words.every((w) => typeof w === 'string' && w.length > 0)) {
      throw new Error('invalid lesson rule');
    }
    return { words: l.words, reason: typeof l.reason === 'string' ? l.reason : '' };
  });
}

function checkSimple(words, ctx, depth) {
  const redirect = ctx.lenient ? null : checkRedirects(words, ctx);
  if (redirect) return redirect;
  const tokens = stripPrefix(words);
  if (!tokens.length) return null;
  const name = tokens[0];
  // A command name made at run time ($p, $(echo pkill), pk?ll, {pkill,x}) is only known to the shell: refuse it.
  if (!ctx.lenient && name !== '[' && name !== '[[' && /[$`*?[\]{}]/.test(name.replace(/^(~|\$\{?HOME\}?)(?=\/)/, ''))) {
    return `the command name ${name} is built at run time (variable, glob, brace or substitution) and cannot be checked: write the command.`;
  }
  const cmd = basename(name);
  const args = tokens.slice(1);
  const lesson = ctx.lessons?.length ? matchLesson(cmd, args, ctx.lessons) : null;
  if (lesson) return `a lesson of the owner forbids this: ${lesson.reason || lesson.words.join(' ')}.`;
  const prefix = words.slice(0, words.length - tokens.length);
  const gitEnv = prefix.some((w) => GIT_ENV.test(w)) || (['export', 'declare', 'typeset', 'readonly'].includes(cmd) && args.some((a) => GIT_ENV.test(a)));
  if (gitEnv && !ctx.lenient) {
    return 'a GIT_* variable points git at another config, directory or program: not for agents.';
  }
  const script = directScript(name, ctx);
  if (script) {
    const reason = checkScriptFile(script, ctx, depth);
    if (reason) return reason;
  }
  if (TRANSFER_TOOLS.has(cmd)) {
    const reason = checkTransfer(cmd, ctx);
    if (reason) return reason;
  }
  if (ROOT_TOOLS.has(cmd)) return `${cmd} is not for agents: root, firewall and kernel changes belong to the owner (lessons 30/11, 29/11).`;
  if (SERVICE_TOOLS.has(cmd) && !(cmd === 'nginx' && args.length > 0 && args.every((a) => ['-t', '-T', '-v', '-V', '-h'].includes(a))) && !(cmd === 'service' && !args.some((a) => SERVICE_ACTIONS.has(a)))) {
    return `${cmd} changes a service that serves the public: test the configuration with a dry run and ask the owner; no agent reloads it (lessons 29/11, 28/11).`;
  }
  if (cmd === 'systemctl' && args.some((a) => SERVICE_ACTIONS.has(a))) {
    return 'systemctl reload/restart/stop of a service is not for agents: a service that serves the public goes through its dry-run script and the owner (lesson 29/11).';
  }
  if (KILL_BY_NAME.has(cmd)) return `${cmd} kills by name and takes other agents' processes (lessons 21/11, 4/12): read the PID from ps or the PID file and run kill <pid>.`;
  if (cmd === 'pgrep' && args.some((a) => a === '-f' || (/^-[a-zA-Z]+$/.test(a) && a.includes('f')) || a === '--full')) {
    return 'pgrep -f matches its own shell (lessons 22/11): use pgrep -x <name> or the PID file.';
  }
  if (cmd === 'kill') return checkKill(args, ctx.lenient);
  if (SHELLS.has(cmd)) {
    const flag = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
    if (flag >= 0) return checkText(args[flag + 1] ?? '', ctx, depth + 1);
    const file = shellScript(args);
    if (!file || file.startsWith('<') || file.startsWith('>')) {
      if (ctx.lenient) return null;
      return `${cmd} reading its program from stdin, a pipe, a here-document or a process substitution cannot be checked: write the commands on the line.`;
    }
    return checkScriptFile(file, ctx, depth);
  }
  if (cmd === 'source' || cmd === '.') {
    const secret = args.length ? checkSecretRead(cmd, [args[0]], ctx) : null;
    if (secret) return secret;
    return args.length ? checkScriptFile(args[0], ctx, depth) : null;
  }
  if (cmd === 'alias') {
    for (const arg of args) {
      const at = arg.indexOf('=');
      const reason = at > 0 ? checkText(arg.slice(at + 1), ctx, depth + 1) : null;
      if (reason) return `alias ${arg.slice(0, at)}: ${reason}`;
    }
    return null;
  }
  if (cmd === 'eval') return checkText(args.join(' '), ctx, depth + 1);
  if (cmd === 'ssh') {
    const words = args.filter((a) => !a.startsWith('-'));
    for (let i = 0; i < words.length; i += 1) {
      const reason = checkText(words[i], ctx, depth + 1) ?? checkText(words.slice(i).join(' '), ctx, depth + 1);
      if (reason) return reason;
    }
    return null;
  }
  if (cmd === 'xargs') {
    let rest = [...args];
    while (rest.length && rest[0].startsWith('-')) {
      if (rest[0] === '--') {
        rest = rest.slice(1);
        break;
      }
      rest = rest.slice(XARGS_VALUE_OPTS.has(rest[0]) ? 2 : 1);
    }
    return rest.length ? checkSimple(rest, ctx, depth + 1) : null;
  }
  if (cmd === 'rm') return checkRm(args, ctx);
  if (cmd === 'find') return checkFind(args, ctx, depth);
  if (cmd === 'git') return checkGit(args, ctx);
  // At the top of the line the full judgement already ran; nested in bash -c, ssh, xargs, a substitution: refused.
  if (cmd === 'prova-soliso.sh') return depth === 0 ? null : 'prova-soliso.sh runs only as the whole command line, not nested in another command.';
  if (cmd === 'pesante.sh' && ctx.remoteHeavy) {
    return 'pesante.sh runs a script of the worktree, which the agent can rewrite, and this vertical proves on soliso: use prova-soliso.sh.';
  }
  if (PRINT_TOOLS.has(cmd)) {
    const reason = checkSecretRead(cmd, args, ctx);
    if (reason) return reason;
  }
  if (ctx.customerNode && SQL_CLIENTS.has(cmd)) {
    const reason = checkCustomerQuery(cmd, args, ctx);
    if (reason) return reason;
  }
  if (READ_TOOLS.has(cmd)) return checkReadTool(cmd, args, ctx);
  return checkHeavy(cmd, args, ctx);
}

function checkText(text, ctx, depth = 0) {
  if (depth > MAX_DEPTH) return ctx.lenient ? null : 'command nested too deeply to be checked.';
  for (const inner of substitutions(text)) {
    const reason = checkText(inner, ctx, depth + 1);
    if (reason) return reason;
  }
  let cwd = ctx.cwd;
  for (const words of splitCommands(text)) {
    if (words[0] === 'cd' && words.length > 1) {
      const next = expand(words[1], cwd, ctx.home);
      cwd = next ?? '/nonexistent-unresolved';
      continue;
    }
    const reason = checkSimple(words, { ...ctx, cwd }, depth);
    if (reason) return reason;
  }
  return null;
}

/** True when commit.sh / commit-from-copy.sh is the command whose output goes into a pipe. */
function commitScriptPiped(text) {
  for (const piece of text.split(/&&|\|\||;|\n/)) {
    if (!piece.includes('|')) continue;
    const head = stripPrefix(piece.split('|')[0].trim().split(/\s+/).filter(Boolean));
    if (head.length && /(^|\/)commit(-from-copy)?\.sh$/.test(head[0])) return true;
  }
  return false;
}

/**
 * Judges one Bash command: { block: reason } when it must not run, { allow } when it is one of the few commands the
 * guard approves by itself (a validated proof run), {} when the normal permission rules decide.
 * @param {string} command
 * @param {{ lessons?: Array<{ words: string[], reason: string }>, cwd?: string, worktree?: string, review?: boolean, remoteHeavy?: boolean, customerNode?: boolean, mcpRoot?: string, home?: string, branch?: string, tmpRoots?: string[], routeProbe?: () => string }} options
 */
function contextFor(options) {
  return {
    cwd: options.cwd ?? options.worktree ?? process.cwd(),
    worktree: options.worktree ? realPath(options.worktree) : '',
    review: Boolean(options.review),
    remoteHeavy: Boolean(options.remoteHeavy),
    customerNode: Boolean(options.customerNode),
    mcpRoot: options.mcpRoot ? realPath(options.mcpRoot) : '',
    home: options.home ?? homedir(),
    branch: options.branch,
    lessons: options.lessons ?? [],
    routeProbe: options.routeProbe,
    // Redirects may also write in a temporary directory; tests pass their own list.
    tmpRoots: (options.tmpRoots ?? [...new Set(['/tmp', tmpdir()])]).map((root) => realPath(root)),
  };
}

export function judgeCommand(command, options = {}) {
  const ctx = contextFor(options);
  const runner = namesProofRunner(command) ? judgeProofRunner(command, ctx) : undefined;
  if (runner?.block) return { block: runner.block };
  if (commitScriptPiped(command)) {
    return { block: 'commit.sh in a pipe loses its exit code (28/11: four failed commits looked fine): run it alone and read the result.' };
  }
  // The normal checks run on every command, a proof line included: no early exit.
  // The inner proof command already passed the fixed list, so the heavy-tool rule (cargo on the PC) does not apply to it.
  const reason = checkText(command, runner ? { ...ctx, remoteHeavy: false } : ctx);
  if (reason) return { block: reason };
  return runner?.allow ? { allow: runner.allow } : {};
}

/** Reason to block one Bash command, or null when it may run (same options as judgeCommand). */
export function checkCommand(command, options = {}) {
  return judgeCommand(command, options).block ?? null;
}

function parseArgs(argv) {
  const out = { review: false, remoteHeavy: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--worktree') out.worktree = argv[++i];
    else if (argv[i] === '--mcp-root') out.mcpRoot = argv[++i];
    else if (argv[i] === '--lessons') out.lessonsPath = argv[++i];
    else if (argv[i] === '--review') out.review = true;
    else if (argv[i] === '--remote-heavy') out.remoteHeavy = true;
    else if (argv[i] === '--customer-node') out.customerNode = true;
  }
  return out;
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  let input;
  try {
    input = JSON.parse(await readStdin());
  } catch {
    process.stderr.write('Blocked by Kepler command guard: the hook input is not readable.\n');
    return 2;
  }
  const command = input?.tool_input?.command;
  if (typeof command !== 'string') return 0;
  if (options.lessonsPath) {
    try {
      options.lessons = readLessons(options.lessonsPath);
    } catch {
      process.stderr.write('Blocked by Kepler command guard: the owner lessons file is not readable.\n');
      return 2;
    }
  }
  const verdict = judgeCommand(command, { ...options, cwd: input.cwd });
  if (verdict.block) {
    process.stderr.write(`Blocked by Kepler command guard: ${verdict.block}\n`);
    return 2;
  }
  if (verdict.allow) {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: verdict.allow } })}\n`,
    );
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    () => {
      process.stderr.write('Blocked by Kepler command guard: internal error (fail closed).\n');
      process.exit(2);
    },
  );
}
