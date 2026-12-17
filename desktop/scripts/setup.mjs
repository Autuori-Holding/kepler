#!/usr/bin/env node
// pnpm run setup: one command from a fresh clone to a running kepler.
//
// 1. Checks Node, then runs pnpm install.
// 2. Runs convex dev --once, which creates or links your Convex deployment and writes .env.local.
// 3. Generates KEPLER_ENCRYPTION_KEY and FILE_PROXY_SECRET and sets each one the deployment is missing, and on a local
//    deployment sets KEPLER_ALLOW_PRIVATE_URLS=1. It never overwrites a value that is already set. Values reach the Convex CLI on stdin, so they never show in a process list
//    or in your shell history. A plain KEPLER_CLAIM_CODE left from older keplers is removed: nothing reads it any more.
// 4. On a deployment with no owner yet, mints a claim code and prints it, here only (claim codes, below).
// 5. Prints the deployment URL and offers to start pnpm dev.
//
// A local deployment ("Start without an account", or convex dev --local) runs only while convex dev does, and convex
// dev --once stops it again. So on one, setup keeps convex dev running as long as setup runs, and says to keep
// pnpm convex running whenever you use kepler.
//
// pnpm run setup -- --new-claim-code [--prod] only mints and prints a fresh claim code: the way back in with every
// device lost, on any OS. It replaces any earlier one.
//
// Claim codes. The deployment keeps only the code's SHA-256 and when it was minted (convex/claim.ts): the code itself
// is printed to this terminal and nowhere else, never to a file, an env var or a command line. It lasts an hour and
// signs in one device. Unless --no-confirm is given, setup then keeps running: a device that enters the code waits, and
// setup shows its name, platform, time and check number and asks you y/N before it can sign in. --no-confirm is for
// headless setups: the code signs the first device that enters it straight in, as long as it lasts.
//
// docs/self-hosting.md says what each variable does.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const MIN_NODE = 24;

/** The deployment secrets setup creates. Neither is ever printed. */
export const SECRETS = [
  { name: 'KEPLER_ENCRYPTION_KEY', make: () => randomBytes(32).toString('base64') },
  { name: 'FILE_PROXY_SECRET', make: () => randomBytes(32).toString('hex') },
];

/** Where older keplers kept the claim code in plain text; setup removes it from a deployment that still has it. */
export const LEGACY_CLAIM_VAR = 'KEPLER_CLAIM_CODE';

/** A fresh claim code: 32 random bytes in hex. */
export const newClaimCode = () => randomBytes(32).toString('hex');

/** The SHA-256 the deployment keeps of a claim code, as convex/claim.ts claimHash computes it. */
export const claimHash = (code) => createHash('sha256').update(code.trim().toLowerCase()).digest('hex');

/** How often setup asks the deployment about sign-ins waiting for an answer. */
export const POLL_MS = 2000;

/** Whether a Node version string ("v24.1.0" or "24.1.0") is new enough. */
export function nodeOk(version) {
  return Number(String(version).replace(/^v/, '').split('.')[0]) >= MIN_NODE;
}

/** The KEY=value pairs of a .env file. Comments and blank lines are skipped, and surrounding quotes are removed. */
export function parseEnv(text) {
  const env = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    const quoted = /^(['"])(.*)\1$/.exec(m[2]);
    env[m[1]] = quoted ? quoted[2] : m[2].replace(/\s+#.*$/, '');
  }
  return env;
}

/** The URL the app connects to, from .env.local as the Convex CLI wrote it. */
export function deploymentUrl(env) {
  return env.VITE_CONVEX_URL || env.CONVEX_URL || env.CONVEX_SELF_HOSTED_URL || null;
}

/** Whether .env.local names a deployment that runs on this computer only while convex dev runs. */
export function localDeployment(env) {
  return /^(anonymous|local):/.test(env.CONVEX_DEPLOYMENT ?? '');
}

/** The variable names in the output of `npx convex env list --names-only`, one per line. */
export function envNames(output) {
  return new Set(output.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(l)));
}

/** The secrets a deployment with these variable names still needs. */
export function missingSecrets(names) {
  return SECRETS.filter((s) => !names.has(s.name));
}

/**
 * What a local deployment (convex dev --local) also gets, unless it's already set: KEPLER_ALLOW_PRIVATE_URLS=1, so model
 * and MCP servers on this computer and its network (Ollama, LM Studio) work. The backend can't tell a local deployment
 * from a public Docker backend with default origins, so it never assumes it.
 */
export function localSettings(env, names) {
  return localDeployment(env) && !names.has('KEPLER_ALLOW_PRIVATE_URLS') ? [{ name: 'KEPLER_ALLOW_PRIVATE_URLS', value: '1' }] : [];
}

// pnpm and the Convex CLI are .cmd shims on Windows, which Node won't spawn without a shell. So pnpm runs from the script
// `pnpm run` names in npm_execpath, and Convex from its own bin script, each under this Node, on every platform.

/** How to start pnpm with these arguments, without a shell. */
export function pnpmCommand(args, env = process.env, platform = process.platform) {
  const pnpm = env.npm_execpath;
  if (pnpm) return /\.[cm]?js$/i.test(pnpm) ? [process.execPath, [pnpm, ...args]] : [pnpm, args];
  if (platform === 'win32') throw new Error('Run this as pnpm run setup (or pnpm auth:keys), so it can find pnpm.');
  return ['pnpm', args];
}

/** How to start the project's Convex CLI with these arguments, without a shell. Needs pnpm install first. */
export function convexCommand(args, root = ROOT) {
  const dir = join(root, 'node_modules', 'convex');
  const { bin } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  return [process.execPath, [join(dir, typeof bin === 'string' ? bin : bin.convex), ...args]];
}

/** What the command line asks for. */
export function options(argv) {
  return { newClaimCode: argv.includes('--new-claim-code'), prod: argv.includes('--prod'), confirm: !argv.includes('--no-confirm') };
}

/** The Convex CLI arguments that run one of convex/claim.ts's internal functions, on prod with `prod`. */
export function claimCall(fn, args, prod) {
  return ['run', `claim:${fn}`, JSON.stringify(args), ...(prod ? ['--prod'] : [])];
}

/** Why setup can't show a claim code here, or null when it can: only a terminal sees it, and confirming needs one to type in. */
export function claimTerminalProblem({ stdoutTTY, stdinTTY, confirm }) {
  if (!stdoutTTY) return 'setup shows the claim code only in a terminal, so it never lands in a log or a file. Run it in a terminal.';
  if (confirm && !stdinTTY) return 'Confirming a sign-in with the claim code needs this terminal to answer y/N. Run setup in a terminal, or add --no-confirm.';
  return null;
}

const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const clockS = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const PLATFORMS = { darwin: 'macOS', win32: 'Windows', linux: 'Linux', ios: 'iOS', android: 'Android', web: 'Web' };

const WIDE = /[\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;

/**
 * Text a device sent about itself as one short, inert line: escape sequences and control, format and line-break
 * characters dropped, look-alike forms (full-width digits and the like) folded, stacked accents and spaces cut down,
 * and at most `columns` wide in a terminal (a wide character counts twice). The deployment cleans it when it stores it
 * too (src/shared/claim.ts deviceLabel); this also covers a deployment that doesn't yet.
 */
export function deviceLabel(s, columns) {
  const clean = String(s ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?/g, '')
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  const chars = [...clean], widths = chars.map((ch) => (WIDE.test(ch) ? 2 : 1));
  if (widths.reduce((a, b) => a + b, 0) <= columns) return clean;
  let used = 0, n = 0;
  while (used + widths[n] <= columns - 1) used += widths[n++];
  return `${chars.slice(0, n).join('').trimEnd()}…`;
}

/** A request's device as the prompt shows it, short enough that the request line never wraps onto the check number's. */
const named = (r) => {
  const platform = r?.platform ? PLATFORMS[r.platform] ?? deviceLabel(r.platform, 12) : '';
  return `${deviceLabel(r?.device, 32) || 'An unnamed device'}${platform ? ` (${platform})` : ''}`;
};

/**
 * Waits for sign-ins with the claim code and asks the owner about each, until one signs in, the code expires, or another
 * setup replaces it. `io` is the deployment and the terminal: state() and decide() call convex/claim.ts, ask() answers
 * true, false, or null when nobody answered within its time. Answers how it ended: 'used', 'expired' or 'replaced'.
 */
export async function confirmClaims(io) {
  const asked = new Set();
  let approved = null;
  for (;;) {
    const s = await io.state();
    if (s.state === 'used') {
      io.print(`\n✓ ${named(s.usedBy ?? approved)} signed in as this Kepler's owner. The claim code is used up.\n`);
      return 'used';
    }
    if (s.state === 'expired' || (s.state === 'live' && io.now() >= s.expiresAt)) {
      io.print('\nThe claim code expired. Run pnpm run setup -- --new-claim-code for a new one.\n');
      return 'expired';
    }
    if (s.state === 'replaced') {
      io.print('\nA newer claim code replaced this one, so this setup stops waiting.\n');
      return 'replaced';
    }
    const next = s.waiting.find((r) => !asked.has(r.id));
    if (!next) {
      await io.sleep(POLL_MS);
      continue;
    }
    asked.add(next.id);
    io.print(`\nSign-in request   ${named(next)} at ${clockS(next.at)}`);
    io.print(`Check number      ${next.check}   (the device shows the same number)`);
    io.print('Only say yes if you just entered the code on that device yourself.');
    const yes = await io.ask(`Let it sign in as this Kepler's owner? [y/N] `, next.until - io.now());
    const result = await io.decide(next.id, yes === true);
    if (result === 'approved') {
      approved = next;
      io.print(`Approved. Waiting for ${named(next)} to finish signing in…`);
    } else if (result === 'expired' || (yes === null && result === 'declined')) io.print('No answer in time, so the request was declined. The device was told; it can ask again.');
    else if (result === 'declined') io.print('Declined. The device was told. The claim code still works until it expires; if you didn’t expect that request, someone else has seen the code: press Ctrl-C and run pnpm run setup -- --new-claim-code.');
    else io.print('That device stopped waiting.');
    if (result !== 'approved') io.print('\nWaiting for a sign-in with the claim code…');
  }
}

function run([cmd, args], options = {}) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    console.error(`\nsetup: \`${[cmd, ...args].join(' ')}\` failed (exit ${r.status}). Fix the error above and run pnpm run setup again.`);
    process.exit(r.status ?? 1);
  }
  return r;
}

/** Runs a Convex CLI command without blocking, and parses what it printed as JSON. */
function runJson(args) {
  const [cmd, argv] = convexCommand(args);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`npx convex ${args.slice(0, 2).join(' ')} failed (exit ${code}): ${err.trim().split('\n').slice(-3).join(' ')}`));
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error(`npx convex ${args.slice(0, 2).join(' ')} printed something setup can't read: ${out.slice(0, 200)}`));
      }
    });
  });
}

/** Removes a plain claim code an older kepler left in the deployment's environment. */
function dropLegacyClaim(prod) {
  const flag = prod ? ['--prod'] : [];
  const listed = run(convexCommand(['env', 'list', '--names-only', ...flag]), { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  if (!envNames(listed.stdout).has(LEGACY_CLAIM_VAR)) return;
  run(convexCommand(['env', 'remove', LEGACY_CLAIM_VAR, ...flag]), { stdio: ['ignore', 'ignore', 'inherit'] });
  console.log(`  Removed the plain ${LEGACY_CLAIM_VAR} an older kepler left on the deployment. Claim codes are kept only as hashes now.`);
}

/** The children setup runs beside itself (pnpm dev, convex dev). */
const children = [];

/** Holds the children's output while a question is open in this terminal, then lets it follow. */
const holdOutput = (on) => children.forEach((c) => c.hold(on));

/**
 * Stops the children and exits once they have. convex dev stops its local backend only on SIGINT, and only while it can
 * still write to setup, so setup waits for it.
 */
async function finish(code) {
  children.forEach((c) => c.stop());
  await Promise.all(children.map((c) => c.done));
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void finish(130));

/** A command as a child of setup, so setup can keep asking about sign-ins in this terminal. */
function startChild([cmd, args]) {
  const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let holding = false;
  const held = [];
  const pass = (stream) => (d) => (holding ? held.push([stream, d]) : stream.write(d));
  child.stdout.on('data', pass(process.stdout));
  child.stderr.on('data', pass(process.stderr));
  const handle = {
    hold(on) {
      holding = on;
      if (on) return;
      for (const [stream, d] of held.splice(0)) stream.write(d);
    },
    stop: () => child.exitCode === null && child.kill('SIGINT'),
    done: new Promise((resolve) => child.on('close', resolve)),
  };
  children.push(handle);
  return handle;
}

async function reachable(url) {
  try {
    return (await fetch(new URL('/version', url), { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

/**
 * On a local deployment that isn't running, starts convex dev and waits until the URL answers, so the URL setup prints
 * works. Answers the running convex dev, or null when setup didn't need to start one.
 */
async function startLocalBackend(env) {
  const url = deploymentUrl(env);
  if (!localDeployment(env) || !url || (await reachable(url))) return null;
  console.log('\n→ Starting your local Convex backend (convex dev)\n');
  const backend = startChild(convexCommand(['dev', '--tail-logs', 'disable']));
  let exited = false;
  backend.done.then(() => (exited = true));
  const until = Date.now() + 120_000;
  while (!exited && Date.now() < until) {
    if (await reachable(url)) return backend;
    await new Promise((r) => setTimeout(r, 500));
  }
  console.error(`\nsetup: the local Convex backend didn't start at ${url}. Run pnpm convex to see why, then run pnpm run setup again.`);
  await finish(1);
}

const LOCAL_NOTE = 'This is a local Convex deployment: it runs on this computer only while pnpm convex (convex dev) runs.';

async function ask(question, ms) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => void finish(130));
  try {
    const answer = (await rl.question(question, { signal: AbortSignal.timeout(Math.max(1000, ms)) })).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } catch (e) {
    if (e?.name !== 'AbortError') throw e;
    process.stdout.write('\n');
    return null;
  } finally {
    rl.close();
  }
}

/**
 * Mints a claim code on the deployment (only its hash leaves this computer), prints it with when it expires, and,
 * unless --no-confirm, waits here for sign-ins with it and asks about each. `dev` is pnpm dev, held while asking.
 */
async function mintAndShow({ prod, confirm }) {
  const problem = claimTerminalProblem({ stdoutTTY: !!process.stdout.isTTY, stdinTTY: !!process.stdin.isTTY, confirm });
  if (problem) {
    console.error(`setup: ${problem}`);
    await finish(1);
  }
  const code = newClaimCode();
  const minted = await runJson(claimCall('mint', { hash: claimHash(code), confirm }, prod));
  holdOutput(true);
  console.log(`  Claim code   ${code}\n`);
  console.log(`  It works once, until ${clock(minted.expiresAt)} (an hour from now), and signs that device in as this Kepler's owner.`);
  console.log(`  It isn't saved anywhere: the deployment keeps only a hash of it. Any earlier claim code no longer works.`);
  if (minted.owned) console.log('  After signing in, sign out any device you lost in Settings → Devices.');
  if (!confirm) {
    console.log('  --no-confirm: the first device that enters it signs in straight away.\n');
    return 'shown';
  }
  console.log('\n  Keep this window open. When a device enters the code, it waits until you confirm it here (y/N).');
  console.log('  Press Ctrl-C to stop; the code then can’t be confirmed, so mint a new one with pnpm run setup -- --new-claim-code.\n');
  console.log('Waiting for a sign-in with the claim code…');
  holdOutput(false);
  return confirmClaims({
    state: () => runJson(claimCall('state', { id: minted.id }, prod)),
    decide: (id, approve) => runJson(claimCall('decide', { id, approve }, prod)),
    ask: async (question, ms) => {
      holdOutput(true);
      try {
        return await ask(question, ms);
      } finally {
        holdOutput(false);
      }
    },
    print: (line) => console.log(line),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  });
}

/** .env.local as the Convex CLI wrote it, or nothing yet. */
function readEnvLocal() {
  const file = join(ROOT, '.env.local');
  return existsSync(file) ? parseEnv(readFileSync(file, 'utf8')) : {};
}

/** Keeps a local backend setup started running until Ctrl-C, so the devices signed in to it can reach it. */
async function keepBackend(backend, url) {
  if (!backend) return;
  console.log(`\nThe local backend keeps running here, so kepler can reach ${url}. Press Ctrl-C to stop it. After that, run pnpm convex in a terminal whenever you use kepler.`);
  await backend.done;
}

async function main() {
  if (!nodeOk(process.versions.node)) {
    console.error(`setup: kepler needs Node ${MIN_NODE} or newer. This is Node ${process.versions.node}.`);
    process.exit(1);
  }

  const opts = options(process.argv.slice(2));
  if (opts.newClaimCode) {
    dropLegacyClaim(opts.prod);
    const env = opts.prod ? {} : readEnvLocal();
    const backend = await startLocalBackend(env);
    console.log(`\n→ New claim code${opts.prod ? ' (production)' : ''}\n`);
    const end = await mintAndShow(opts);
    if (end === 'used' || end === 'shown') await keepBackend(backend, deploymentUrl(env));
    await finish(end === 'used' || end === 'shown' ? 0 : 1);
  }

  console.log('\n→ Installing dependencies (pnpm install)\n');
  run(pnpmCommand(['install']));

  console.log('\n→ Creating or linking your Convex deployment (convex dev --once)\n');
  run(convexCommand(['dev', '--once']));

  console.log('\n→ Setting deployment secrets\n');
  const listed = run(convexCommand(['env', 'list', '--names-only']), { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' });
  const missing = missingSecrets(envNames(listed.stdout));
  for (const s of SECRETS) {
    if (!missing.includes(s)) {
      console.log(`  ${s.name} is already set. Left as it is.`);
      continue;
    }
    run(convexCommand(['env', 'set', s.name]), { input: s.make(), stdio: ['pipe', 'ignore', 'inherit'] });
    console.log(`  ${s.name} set.`);
  }
  for (const s of localSettings(readEnvLocal(), envNames(listed.stdout))) {
    run(convexCommand(['env', 'set', s.name, s.value]), { stdio: ['ignore', 'ignore', 'inherit'] });
    console.log(`  ${s.name}=${s.value} set: this local deployment can reach servers on this computer and its network.`);
  }
  dropLegacyClaim(false);

  console.log('\n→ Account signing keys (pnpm auth:keys)\n');
  run([process.execPath, [join(ROOT, 'scripts', 'authKeys.mjs')]]);

  const env = readEnvLocal();
  const url = deploymentUrl(env);
  const backend = await startLocalBackend(env);
  const { owned } = await runJson(['run', 'claim:deployment']);

  console.log(`\nkepler is set up. On first launch the app asks for the Convex URL, then for ${owned ? 'a code' : 'the claim code, which creates your account'}:\n`);
  console.log(`  Convex URL   ${url ?? '(not found in .env.local; see the Convex output above)'}`);
  if (localDeployment(env)) {
    console.log(`\n  ${LOCAL_NOTE} Setup keeps it running until setup ends.`);
    console.log('  After that, keep pnpm convex running in another terminal whenever you use kepler.');
  }
  if (owned) {
    console.log('\n  This deployment already has an owner. Sign more devices in with a pairing code from Settings → Devices → Pair a device.');
    console.log('  Lost every device? pnpm run setup -- --new-claim-code mints a new claim code.');
  }
  console.log('\nThis is your Convex development deployment. docs/self-hosting.md covers production, Google Calendar, Slack and Asana.\n');

  const startNow = async () => {
    if (!process.stdin.isTTY) return false;
    holdOutput(true);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on('SIGINT', () => void finish(130));
    const answer = (await rl.question('Start kepler now with pnpm dev? [Y/n] ')).trim().toLowerCase();
    rl.close();
    holdOutput(false);
    return answer === '' || answer === 'y' || answer === 'yes';
  };
  const runDev = async (dev) => {
    console.log(`kepler keeps running here${backend ? ' with its local backend' : ''}. Quit it to end setup.`);
    const code = await dev.done;
    if (backend) console.log('\nNext time, run pnpm convex in one terminal and pnpm dev in another.');
    await finish(code ?? 0);
  };

  if (owned || !opts.confirm) {
    if (!owned) await mintAndShow(opts);
    if (await startNow()) await runDev(startChild(pnpmCommand(['dev'])));
    console.log('Start kepler with: pnpm dev');
    await keepBackend(backend, url);
    return;
  }

  const dev = (await startNow()) ? startChild(pnpmCommand(['dev'])) : null;
  if (!dev) console.log('Start kepler in another terminal with pnpm dev, or open it on any device.\n');
  const end = await mintAndShow(opts);
  if (dev) await runDev(dev);
  if (end !== 'used') await finish(1);
  await keepBackend(backend, url);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
