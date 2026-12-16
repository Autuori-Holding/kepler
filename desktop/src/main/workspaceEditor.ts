import type { IPty } from 'node-pty';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { app, BrowserWindow, dialog, type WebContents } from 'electron';
import { createWorkspaceLanguageServer, type WorkspaceLanguageKind } from './workspaceLanguageServer';
import { ipcHandle } from './guard';
import { localDockerInvocation } from './workspaceTools';
import { redactSecrets } from './securityHelpers';
import type { WorkspaceCommand, WorkspaceJob, WorkspaceMatch } from '../shared/workspaceEditor';

const maxText = 1024 * 1024;
const excluded = new Set(['.git', 'node_modules', '.vdo']);
const execute = promisify(execFile);

export function registerWorkspaceEditor(isMain: (window: BrowserWindow | null) => boolean): void {
  const roots = new WeakMap<WebContents, string>();
  const jobs = new Map<string, { root: string; view: WorkspaceJob; child: ChildProcess }>();

  const shells = new Map<WebContents, { id: string; root: string; pty: IPty; output: string; exitCode?: number }>();

  const languageServers = new Map<WebContents, { root: string; kind: WorkspaceLanguageKind; server: ReturnType<typeof createWorkspaceLanguageServer> }>();

  const managedSenders = new WeakSet<WebContents>();

  function trackSender(sender: WebContents) {
    if (managedSenders.has(sender)) return;
    managedSenders.add(sender);
    sender.once('destroyed', () => { closeShell(sender); closeLanguageServer(sender); });
  }

  function closeLanguageServer(sender: WebContents) {
    languageServers.get(sender)?.server.close();
    languageServers.delete(sender);
  }

  ipcHandle('workspace-editor:language', async ({ sender }, path: unknown, text: unknown, line: unknown, character: unknown, operation?: unknown) => {
    const root = rootFor(sender);
    if (typeof path !== 'string' || !/\.(?:[cm]?[jt]sx?|rs)$/i.test(path) || typeof text !== 'string' ||
      Buffer.byteLength(text) > maxText || typeof line !== 'number' || typeof character !== 'number' ||
      !Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
      throw new Error('Code suggestions are available for JavaScript, TypeScript and Rust files.');
    }
    const file = scoped(root, path);
    const kind = /\.rs$/i.test(path) ? 'rust' : 'typescript';
    let active = languageServers.get(sender);
    if (!active || active.root !== root || active.kind !== kind) {
      closeLanguageServer(sender);
      active = { root, kind, server: createWorkspaceLanguageServer(root, kind) };
      languageServers.set(sender, active);
      trackSender(sender);
    }
    try {
      if (operation === 'definition') {
        return (await active.server.definition(file, text, { line, character })).filter((target) => {
          try { return lstatSync(scoped(root, target.path)).isFile(); }
          catch { return false; }
        });
      }
      return await active.server.complete(file, text, { line, character });
    } catch (error) {
      if (languageServers.get(sender) === active) closeLanguageServer(sender);
      throw error;
    }
  });

  function closeShell(sender: WebContents) {
    const shell = shells.get(sender);
    if (!shell) return;
    shells.delete(sender);
    if (shell.exitCode === undefined) shell.pty.kill();
  }

  function terminalSize(cols: unknown, rows: unknown) {
    if (typeof cols !== 'number' || typeof rows !== 'number' || !Number.isInteger(cols) ||
      !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 2 || rows > 300) {
      throw new Error('Invalid terminal size.');
    }
    return { cols, rows };
  }

  function shellFor(sender: WebContents, id: unknown) {
    const root = rootFor(sender);
    const shell = shells.get(sender);
    if (!shell || shell.id !== id || shell.root !== root) throw new Error('Terminal is closed.');
    return shell;
  }

  ipcHandle('workspace-editor:shell-start', async ({ sender }, cols: unknown, rows: unknown) => {
    const root = rootFor(sender);
    if (process.platform !== 'linux') throw new Error('The local terminal in this beta requires Linux.');
    const dimensions = terminalSize(cols, rows);
    const { spawn: spawnPty } = await import('node-pty');
    if (sender.isDestroyed() || rootFor(sender) !== root) throw new Error('The active workspace changed.');
    closeShell(sender);
    const env = { ...process.env };
    delete env.AUTCIR_ENCRYPTION_KEY;
    delete env.ELECTRON_RUN_AS_NODE;
    const binary = env.SHELL && isAbsolute(env.SHELL) && existsSync(env.SHELL) ? env.SHELL : '/bin/sh';
    const pty = spawnPty(binary, [], { name: 'xterm-256color', cwd: root, env, ...dimensions });
    const shell: { id: string; root: string; pty: IPty; output: string; exitCode?: number } =
      { id: randomUUID(), root, pty, output: '' };
    shells.set(sender, shell);
    pty.onData((data) => { shell.output = (shell.output + data).slice(-256 * 1024); });
    pty.onExit(({ exitCode }) => { shell.exitCode = exitCode; });
    trackSender(sender);
    return shell.id;
  });

  ipcHandle('workspace-editor:shell-read', ({ sender }, id: unknown) => {
    const shell = shellFor(sender, id);
    const { output, exitCode } = shell;
    shell.output = '';
    return { output, exitCode };
  });

  ipcHandle('workspace-editor:shell-write', ({ sender }, id: unknown, input: unknown) => {
    const shell = shellFor(sender, id);
    if (typeof input !== 'string' || Buffer.byteLength(input) > 65536) throw new Error('Terminal input is too large.');
    if (shell.exitCode === undefined) shell.pty.write(input);
  });

  ipcHandle('workspace-editor:shell-resize', ({ sender }, id: unknown, cols: unknown, rows: unknown) => {
    const shell = shellFor(sender, id);
    const size = terminalSize(cols, rows);
    if (shell.exitCode === undefined) shell.pty.resize(size.cols, size.rows);
  });

  ipcHandle('workspace-editor:shell-close', ({ sender }, id: unknown) => {
    if (shells.get(sender)?.id === id) closeShell(sender);
  });

  function folderRecord() {
    return join(app.getPath('userData'), 'last-workspace.json');
  }

  function rememberFolder(sender: WebContents, root: string) {
    const record = folderRecord();
    const temporary = record + '.' + randomUUID();
    mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temporary, JSON.stringify(root), { flag: 'wx', mode: 0o600 });
      renameSync(temporary, record);
    } finally {
      rmSync(temporary, { force: true });
    }
    if (roots.get(sender) !== root) { closeShell(sender); closeLanguageServer(sender); }
    roots.set(sender, root);
  }

  function stopJob(job: { view: WorkspaceJob; child: ChildProcess }) {
    if (job.view.status !== 'running') return;
    if (process.platform !== 'win32' && job.child.pid) {
      try { process.kill(-job.child.pid, 'SIGTERM'); } catch { job.child.kill(); }
    } else {
      job.child.kill();
    }
    job.view.status = 'stopping';
  }

  app.once('will-quit', () => { jobs.forEach(stopJob); shells.forEach((_shell, sender) => closeShell(sender)); languageServers.forEach((_language, sender) => closeLanguageServer(sender)); });

  function rootFor(sender: WebContents): string {
    const root = roots.get(sender);
    if (!root || !isMain(BrowserWindow.fromWebContents(sender))) throw new Error('Open a workspace folder first.');
    return root;
  }

  function scoped(root: string, value: unknown): string {
    if (typeof value !== 'string' || value.length > 4096 || isAbsolute(value) || /[\0\\]/.test(value)) {
      throw new Error('Invalid workspace path.');
    }
    const parts = value ? value.split('/') : [];
    if (parts.some((part) => !part || part === '.' || part === '..' || excluded.has(part))) {
      throw new Error('Invalid workspace path.');
    }
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) throw new Error('Symbolic links are outside the editor scope.');
    }
    const resolved = realpathSync(current);
    const child = relative(root, resolved);
    if (child === '..' || child.startsWith(`..${sep}`) || isAbsolute(child)) {
      throw new Error('The path is outside the workspace.');
    }
    return resolved;
  }

  function readFile(file: string, path: string) {
    if (!lstatSync(file).isFile()) throw new Error('Select a regular text file.');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > maxText) throw new Error('Select a regular text file up to 1 MiB.');
      const data = readFileSync(fd);
      if (data.length > maxText || data.includes(0)) throw new Error('Select a UTF-8 text file up to 1 MiB.');
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
      return { path, text, revision: createHash('sha256').update(data).digest('hex') };
    } finally {
      closeSync(fd);
    }
  }

  ipcHandle('workspace-editor:compatible-host', async ({ sender }, input: unknown) => {
    if (!isMain(BrowserWindow.fromWebContents(sender))) throw new Error('Use Kepler desktop to manage extensions.');
    if (!input || typeof input !== 'object') throw new Error('Invalid extension operation.');
    const { action, id, version } = input as Record<string, unknown>;
    const profile = join(app.getPath('userData'), 'compatible-editor');
    const baseArgs = ['--user-data-dir', join(profile, 'settings'), '--extensions-dir', join(profile, 'extensions')];
    let args: string[];
    if (action === 'open') args = ['--new-window', '--', rootFor(sender)];
    else if (action === 'list') args = ['--list-extensions', '--show-versions'];
    else {
      if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}\.[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/.test(id)) {
        throw new Error('Select an Open VSX extension.');
      }
      if (action === 'remove') args = ['--uninstall-extension', id];
      else if (action === 'install' && typeof version === 'string' && version.length <= 80 &&
        /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)) args = ['--install-extension', `${id}@${version}`];
      else throw new Error('Unsupported extension operation.');
    }
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !name.startsWith('VSCODE_GALLERY_') && name !== 'VSCODE_IPC_HOOK_CLI' && name !== 'AUTCIR_ENCRYPTION_KEY' && name !== 'ELECTRON_RUN_AS_NODE')),
      VSCODE_GALLERY_SERVICE_URL: 'https://open-vsx.org/vscode/gallery',
      VSCODE_GALLERY_ITEM_URL: 'https://open-vsx.org/vscode/item',
      VSCODE_GALLERY_LATEST_URL_TEMPLATE: 'https://open-vsx.org/vscode/gallery/{publisher}/{name}/latest',
    };
    try {
      const managed = join(homedir(), '.local', 'opt', 'vdo-vscodium', 'bin', 'codium');
      return (await execute(existsSync(managed) ? managed : 'codium', [...baseArgs, ...args], { env, timeout: 90000, maxBuffer: 128 * 1024 })).stdout.trim();
    } catch (error) {
      const failure = error as { stderr?: string; code?: string };
      throw new Error(redactSecrets(failure.stderr?.trim() || (failure.code === 'ENOENT'
        ? 'Install VSCodium and enable its codium command to use the Open VSX extension host.' : 'VSCodium could not complete the request.')));
    }
  });

  ipcHandle('workspace-editor:choose-repository', async ({ sender }) => {
    const window = BrowserWindow.fromWebContents(sender);
    if (!window || !isMain(window)) throw new Error('Repository selection is available in the main window.');
    const result = await dialog.showOpenDialog(window, { title: 'Choose a local Git repository', properties: ['openDirectory'] });
    return result.canceled || !result.filePaths[0] ? null : realpathSync(result.filePaths[0]);
  });

  ipcHandle('workspace-editor:open', async ({ sender }, hint: unknown) => {
    const window = BrowserWindow.fromWebContents(sender);
    if (!window || !isMain(window)) throw new Error('The editor is available in the main window.');
    const defaultPath = typeof hint === 'string' && hint.length <= 4096 && isAbsolute(hint) && !hint.includes('\0') ? hint : undefined;
    const result = await dialog.showOpenDialog(window, { title: 'Open Kepler workspace', defaultPath, properties: ['openDirectory'] });
    if (result.canceled || !result.filePaths[0]) return null;
    const root = realpathSync(resolve(result.filePaths[0]));
    rememberFolder(sender, root);
    return root;
  });

  ipcHandle('workspace-editor:clone', async ({ sender }, input: unknown) => {
    const owner = BrowserWindow.fromWebContents(sender);
    if (!owner || !isMain(owner)) throw new Error('The editor is available in the main window.');
    if (typeof input !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input)) {
      throw new Error('Enter a GitHub repository as owner/repository.');
    }
    const result = await dialog.showOpenDialog(owner, {
      title: 'Choose a destination for the GitHub clone', properties: ['openDirectory', 'createDirectory'],
    });
    if (result.canceled || !result.filePaths[0]) return null;
    const target = join(realpathSync(result.filePaths[0]), input.split('/')[1]);
    if (existsSync(target)) throw new Error('A file or folder already uses that repository name.');
    await execute('gh', ['repo', 'clone', `github.com/${input}`, target], {
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
      timeout: 120000, maxBuffer: 512 * 1024,
    });
    const root = realpathSync(target);
    rememberFolder(sender, root);
    return root;
  });

  ipcHandle('workspace-editor:list', ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    return readdirSync(scoped(root, input), { withFileTypes: true })
      .filter((entry) => !excluded.has(entry.name) && (entry.isDirectory() || entry.isFile()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .map((entry) => ({
        path: input ? `${input}/${entry.name}` : entry.name, name: entry.name, directory: entry.isDirectory(),
      }));
  });

  ipcHandle('workspace-editor:read', ({ sender }, input: unknown) =>
    readFile(scoped(rootFor(sender), input), input as string));

  ipcHandle('workspace-editor:save', ({ sender }, input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('Invalid editor request.');
    const { path, text, revision } = input as Record<string, unknown>;
    if (typeof text !== 'string' || Buffer.byteLength(text) > maxText || text.includes('\0') || typeof revision !== 'string') {
      throw new Error('The editor accepts UTF-8 text files up to 1 MiB.');
    }
    const target = scoped(rootFor(sender), path);
    if (readFile(target, path as string).revision !== revision) throw new Error('The file changed on disk. Reload it before saving.');
    const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, text, { flag: 'wx', mode: lstatSync(target).mode & 0o777 });
      if (readFile(target, path as string).revision !== revision) throw new Error('The file changed on disk. Reload it before saving.');
      renameSync(temporary, target);
      return readFile(target, path as string);
    } finally {
      rmSync(temporary, { force: true });
    }
  });

  ipcHandle('workspace-editor:current', ({ sender }) => {
    if (!isMain(BrowserWindow.fromWebContents(sender))) return null;
    const active = roots.get(sender);
    if (active) return active;
    try {
      const path: unknown = JSON.parse(readFileSync(folderRecord(), 'utf8'));
      if (typeof path !== 'string' || !isAbsolute(path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) return null;
      roots.set(sender, path);
      return path;
    } catch {
      return null;
    }
  });

  ipcHandle('workspace-editor:create', ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (typeof input !== 'string' || input.length > 4096 || isAbsolute(input)) throw new Error('Enter a filename inside the workspace.');
    const paths = input.split('/');
    const name = paths.pop() ?? '';
    if (!name || name === '.' || name === '..' || excluded.has(name) || /[\\:\0]/.test(name)) {
      throw new Error('Enter a valid filename.');
    }
    const target = join(scoped(root, paths.join('/')), name);
    writeFileSync(target, '', { flag: 'wx', mode: 0o600 });
    return readFile(target, input);
  });

  ipcHandle('workspace-editor:search', async ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (typeof input !== 'string' || !input.trim() || input.length > 240 || /[\r\n\0]/.test(input)) {
      throw new Error('Enter a search term up to 240 characters.');
    }
    let output: string;
    try {
      ({ stdout: output } = await execute('rg', [
        '--no-config', '--json', '--fixed-strings', '--ignore-case', '--max-count', '6',
        '--max-filesize', '1M', '--glob', '!node_modules/**', '--glob', '!.vdo/**', '--', input.trim(), '.',
      ], { cwd: root, timeout: 8000, maxBuffer: 2 * 1024 * 1024 }));
    } catch (error) {
      const failure = error as { code?: string | number };
      if (failure.code === 1) return [];
      if (failure.code === 'ENOENT') throw new Error('Install ripgrep to search across this project.');
      throw new Error('Search exceeded its limits or could not read the project. Try a more specific term.');
    }
    const matches: WorkspaceMatch[] = [];
    for (const line of output.trim().split('\n')) {
      if (!line) continue;
      const result = JSON.parse(line) as { type: string; data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number } };
      if (result.type !== 'match') continue;
      const path = result.data?.path?.text?.replace(/^\.\//, '');
      const text = result.data?.lines?.text;
      const lineNumber = result.data?.line_number;
      if (!path || text === undefined || !lineNumber || path.split('/').some((part) => excluded.has(part))) continue;
      matches.push({ path, line: lineNumber, text: redactSecrets(text.trim()).slice(0, 320) });
      if (matches.length === 100) break;
    }
    return matches;
  });

  ipcHandle('workspace-editor:jobs', ({ sender }) => {
    const root = rootFor(sender);
    return [...jobs.values()].filter((job) => job.root === root).map((job) => ({
      ...job.view, output: redactSecrets(job.view.output),
    }));
  });

  ipcHandle('workspace-editor:stop', ({ sender }, id: unknown) => {
    const root = rootFor(sender);
    const job = typeof id === 'string' ? jobs.get(id) : undefined;
    if (!job || job.root !== root) throw new Error('Task not found in this workspace.');
    stopJob(job);
  });

  ipcHandle('workspace-editor:run', async ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (typeof input !== 'string' || !/^(dev|test|build|compose-(up|stop|status|logs))$/.test(input)) {
      throw new Error('Unsupported workspace command.');
    }
    const command = input as WorkspaceCommand;
    const env = { ...process.env };
    delete env.AUTCIR_ENCRYPTION_KEY;
    delete env.ELECTRON_RUN_AS_NODE;
    let binary: string;
    let args: string[];
    if (command.startsWith('compose-')) {
      const file = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml']
        .find((name) => existsSync(join(root, name)));
      if (!file) throw new Error('No Compose file found in the workspace root.');
      const action = command === 'compose-up' ? ['up', '-d'] : command === 'compose-stop' ? ['stop'] :
        command === 'compose-status' ? ['ps', '--all'] : ['logs', '--tail', '150', '--no-color'];
      const docker = await localDockerInvocation(['compose', '--file', scoped(root, file), ...action]);
      delete env.DOCKER_CONTEXT;
      delete env.DOCKER_HOST;
      binary = 'docker';
      args = docker.args;
    } else {
      const manifest = JSON.parse(readFile(scoped(root, 'package.json'), 'package.json').text) as { scripts?: Record<string, unknown> };
      if (typeof manifest.scripts?.[command] !== 'string') throw new Error(`The workspace has no ${command} script.`);
      binary = existsSync(join(root, 'bun.lock')) ? 'bun' : existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm';
      args = ['run', command];
    }
    if (rootFor(sender) !== root) throw new Error('The active workspace changed.');
    const active = [...jobs.values()].filter(({ view }) => view.status === 'running' || view.status === 'stopping');
    if (active.some((job) => job.root === root && job.view.command === command)) throw new Error('This task is already running.');
    if (active.length >= 8) throw new Error('Stop a running task before starting another.');
    for (const [id, job] of jobs) {
      if (jobs.size < 20) break;
      if (job.view.status === 'finished' || job.view.status === 'failed') jobs.delete(id);
    }
    const id = randomUUID();
    const child = spawn(binary, args, { cwd: root, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const view: WorkspaceJob = { id, command, status: 'running', output: '' };
    jobs.set(id, { root, view, child });
    const append = (data: Buffer) => { view.output = (view.output + data.toString('utf8')).slice(-48_000); };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (error) => {
      append(Buffer.from(error.message));
      view.status = 'failed';
    });
    child.once('close', (code) => {
      view.exitCode = code;
      view.status = code === 0 || view.status === 'stopping' ? 'finished' : 'failed';
    });
  });

  async function git(root: string, args: string[], timeout = 8000) {
    try {
      return (await execute('git', ['--no-pager', '--literal-pathspecs', '-C', root, ...args], {
        timeout, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })).stdout;
    } catch (error) {
      const failure = error as { stderr?: string; code?: string };
      throw new Error(redactSecrets(failure.stderr?.trim() || (failure.code === 'ENOENT'
        ? 'Install Git to use source control.' : 'Git could not complete the command.')));
    }
  }

  const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color'];
  ipcHandle('workspace-editor:diff', async ({ sender }) => {
    const root = rootFor(sender);
    const [branch, status, stagedPatch] = await Promise.all([
      git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => git(root, ['symbolic-ref', '--short', 'HEAD'])),
      git(root, ['status', '--short', '--untracked-files=normal']),
      git(root, ['diff', ...diffOptions, '--cached']),
    ]);
    const patch = await git(root, ['diff', ...diffOptions, 'HEAD', '--', '.'])
      .catch(() => git(root, ['diff', ...diffOptions, '--', '.']));
    const stagedTree = stagedPatch ? (await git(root, ['write-tree'])).trim() : null;
    return { branch: branch.trim(), status, patch, stagedPatch, stagedTree };
  });

  ipcHandle('workspace-editor:git', async ({ sender }, input: unknown) => {
    const root = rootFor(sender);
    if (!input || typeof input !== 'object') throw new Error('Invalid Git operation.');
    const { action, path, message, stagedTree, branch, title, body } = input as Record<string, unknown>;
    if (action === 'stage') {
      if (typeof path !== 'string' || !path || !lstatSync(scoped(root, path)).isFile()) throw new Error('Select one file to stage.');
      await git(root, ['add', '--', path]);
      return 'File staged.';
    }
    if (action === 'commit') {
      if (typeof message !== 'string' || !message.trim() || message.length > 2000 || message.includes('\0')) throw new Error('Enter a commit message.');
      if (typeof stagedTree !== 'string' || !/^[0-9a-f]{40,64}$/.test(stagedTree) ||
        (await git(root, ['write-tree'])).trim() !== stagedTree) {
        throw new Error('Staged files changed. Refresh Git diff before committing.');
      }
      return (await git(root, ['commit', '-m', message.trim()], 60000)).trim();
    }
    if (action === 'push') {
      const current = (await git(root, ['symbolic-ref', '--short', 'HEAD'])).trim();
      if (branch !== current) throw new Error('The active branch changed. Refresh Git diff before pushing.');
      return (await git(root, ['push', '--no-force', '--porcelain', 'origin', `HEAD:refs/heads/${current}`], 60000)).trim();
    }
    if (action === 'pull-request') {
      if (typeof title !== 'string' || !title.trim() || title.length > 200 || /[\r\n\0]/.test(title) ||
        typeof body !== 'string' || body.length > 20000 || body.includes('\0')) throw new Error('Enter a valid PR title and description.');
      const current = (await git(root, ['symbolic-ref', '--short', 'HEAD'])).trim();
      if (branch !== current) throw new Error('The active branch changed. Refresh Git diff.');
      const origin = (await git(root, ['remote', 'get-url', 'origin'])).trim();
      const slug = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?$/i.exec(origin)?.[1];
      if (!slug) throw new Error('The origin remote must be a GitHub repository.');
      const ref = `refs/heads/${current}`;
      const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
      const remoteHead = (await git(root, ['ls-remote', '--exit-code', 'origin', ref], 20000)).split('\t')[0];
      if (remoteHead !== head) throw new Error('Push the current commit before opening a PR.');
      try {
        const { stdout } = await execute('gh', ['pr', 'create', '--repo', slug, '--head', current, '--title', title.trim(), '--body', body], {
          cwd: root, timeout: 60000, maxBuffer: 128 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
        });
        return stdout.trim();
      } catch (error) {
        const failure = error as { stderr?: string; code?: string };
        throw new Error(redactSecrets(failure.stderr?.trim() || (failure.code === 'ENOENT'
          ? 'Install and sign in to GitHub CLI to create a PR.' : 'GitHub CLI could not create the pull request.')));
      }
    }
    throw new Error('Unsupported Git operation.');
  });
}
