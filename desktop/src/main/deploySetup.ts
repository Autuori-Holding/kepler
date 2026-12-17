// Puts Kepler on a Convex deployment from the first run, with a deploy key the owner pasted, so a downloaded Kepler needs no
// Node, git or terminal: the same steps as pnpm run setup (scripts/setup.mjs), run from here.
//
// 1. Pushes the backend this build carries (resources/backend, written by scripts/backendKit.mjs) with its own Convex
//    CLI, in a utility process: Electron's Node child, which works with the RunAsNode fuse off (scripts/fuses.mjs).
// 2. Sets KEPLER_ENCRYPTION_KEY and FILE_PROXY_SECRET where they're missing, and drops a plain KEPLER_CLAIM_CODE.
// 3. Sets Convex Auth's signing keys unless the deployment has them, as scripts/authKeys.mjs does.
// 4. Mints a claim code (convex/claim.ts) and spends it on this device's sign-in at once, so it lands signed in as the
//    owner with no code to copy and no y/N.
//
// Why step 4 keeps the claim model sound: a claim code proves the owner holds the deployment's admin access, which is
// why pnpm run setup can mint one through the CLI. A deploy key that can push code and set environment variables is that
// access, so the device holding it may claim the deployment. The code is made here, only its SHA-256 goes to the
// deployment, it never leaves this process, and it's spent seconds later. It's minted without the y/N confirmation,
// because the one who would answer it is the one signing in. Minting replaces any earlier claim code, as setup's does.
//
// The key lives in memory for one setup only. It reaches the CLI in its environment, never its arguments, and every
// error the window sees has it taken out (shared/deploySetup.ts redact). It is never saved, logged or sent anywhere but
// the deployment and, for a Convex Cloud key, Convex's own API that tells the CLI where the deployment is.
import { app, utilityProcess } from 'electron';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deploymentUrl } from '../shared/accounts';
import { redact, setupTarget, type SetupStep, type SetupTarget } from '../shared/deploySetup';
import { t } from '../shared/i18n';
import { signIn } from './session';

/** The deployment secrets pnpm run setup creates (scripts/setup.mjs SECRETS), made the same way. */
export const SECRETS = [
  { name: 'KEPLER_ENCRYPTION_KEY', make: () => randomBytes(32).toString('base64') },
  { name: 'FILE_PROXY_SECRET', make: () => randomBytes(32).toString('hex') },
];

/** Where older keplers kept the claim code in plain text. */
const LEGACY_CLAIM_VAR = 'KEPLER_CLAIM_CODE';

/** How long a push may take before setup gives up on it. */
const PUSH_MS = 5 * 60_000;

/** Convex Auth's signing keys, as scripts/authKeys.mjs makes them: the private key PEM on one line, and its JWKS. */
export function authKeys(): { JWT_PRIVATE_KEY: string; JWKS: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    JWT_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trimEnd().replace(/\n/g, ' '),
    JWKS: JSON.stringify({ keys: [{ use: 'sig', alg: 'RS256', ...publicKey.export({ format: 'jwk' }) }] }),
  };
}

/** The backend this build carries: resources/backend when packaged, out/backend (pnpm build) when run from source. */
export const kitDir = (): string => (app.isPackaged ? join(process.resourcesPath, 'backend') : join(app.getAppPath(), 'out', 'backend'));

/**
 * The CLI's environment: this app's, minus any Convex or Node settings it has, plus the one deployment to act on. A deploy
 * key goes in CONVEX_DEPLOY_KEY; a self-hosted backend takes its URL and admin key.
 */
export function cliEnv(target: SetupTarget, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !/^(CONVEX_|NODE_OPTIONS$|ELECTRON_RUN_AS_NODE$)/.test(k)) env[k] = v;
  if (target.kind === 'cloud') env.CONVEX_DEPLOY_KEY = target.key;
  else Object.assign(env, { CONVEX_SELF_HOSTED_URL: target.url, CONVEX_SELF_HOSTED_ADMIN_KEY: target.key });
  return env;
}

/** The words for a step that failed, from what the CLI or the deployment said (already redacted). */
export function failure(text: string): string {
  if (/permission|forbidden|not authorized to|does not have access/i.test(text)) return t('shell.setup.err.permission');
  if (/\b401\b|\b403\b|unauthori[sz]ed|BadAdminKey|BadDeployKey|InvalidDeployKey|invalid (?:deploy|admin) key|new key which you can find/i.test(text)) return t('shell.setup.err.key');
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|fetch failed|network|socket hang up|timed out/i.test(text)) return t('shell.setup.err.network');
  const last = text.trim().split(/\r?\n/).map((l) => l.replace(/^[\s✖✘›>-]+/, '').trim()).filter(Boolean).pop();
  return last ? t('shell.setup.err.other', { detail: last.slice(0, 240) }) : t('shell.setup.err.unknown');
}

/** Pushes the carried backend to the deployment. Answers null, or what the CLI said when it failed (with the key in it). */
function push(target: SetupTarget, kit: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = utilityProcess.fork(join(kit, 'node_modules', 'convex', 'bin', 'main.js'), ['deploy', '--yes', '--typecheck', 'disable', '--codegen', 'disable'], {
      cwd: kit,
      env: cliEnv(target),
      stdio: 'pipe',
      serviceName: 'Kepler setup',
    });
    let said = '';
    const hear = (d: Buffer) => (said = (said + d.toString()).slice(-8000));
    child.stdout?.on('data', hear);
    child.stderr?.on('data', hear);
    const timer = setTimeout(() => {
      said += '\ntimed out';
      child.kill();
    }, PUSH_MS);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? null : said || `exit ${code}`);
    });
  });
}

/** Calls the deployment's own HTTP API as its admin. Answers the value, or throws with what the deployment said. */
async function admin(target: SetupTarget, path: string, body: unknown): Promise<unknown> {
  const r = await fetch(new URL(path, `${target.url}/`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Convex ${target.key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await r.text();
  if (!r.ok && r.status !== 560) throw new Error(`${r.status} ${text}`);
  if (!text) return null;
  const json = JSON.parse(text) as { status?: string; value?: unknown; errorMessage?: string };
  if (json.status === 'error') throw new Error(json.errorMessage ?? 'error');
  return json.value ?? null;
}

const run = (target: SetupTarget, kind: 'query' | 'mutation', fn: string, args: Record<string, unknown>) => admin(target, `api/${kind}`, { path: fn, args: [args], format: 'convex_encoded_json' });
const setEnv = (target: SetupTarget, changes: { name: string; value: string | null }[]) => admin(target, 'api/update_environment_variables', { changes });

let running = false;

/**
 * Puts Kepler on the deployment at `url` with `key` and signs this device in as its owner, telling `step` as each part
 * starts. Answers null when it's signed in, or why not, in words for the window, with the key never in them.
 */
export async function setUpDeployment(input: { url: string; key: string }, step: (s: SetupStep) => void): Promise<string | null> {
  const target = setupTarget(deploymentUrl(input.url), input.key);
  if ('problem' in target) return t(`shell.setup.key.${target.problem}`, { name: target.keyFor ?? '' });
  const kit = kitDir();
  if (!existsSync(join(kit, 'node_modules', 'convex', 'package.json'))) return t('shell.setup.err.noKit');
  if (running) return t('shell.setup.err.busy');
  running = true;
  const clean = (e: unknown) => failure(redact(e instanceof Error ? e.message : String(e), target.key));
  try {
    step('push');
    const said = await push(target, kit);
    if (said !== null) return failure(redact(said, target.key));

    step('secrets');
    const vars = (await run(target, 'query', '_system/cli/queryEnvironmentVariables', {})) as { name: string }[];
    const names = new Set(vars.map((v) => v.name));
    const changes: { name: string; value: string | null }[] = SECRETS.filter((s) => !names.has(s.name)).map((s) => ({ name: s.name, value: s.make() }));
    if (names.has(LEGACY_CLAIM_VAR)) changes.push({ name: LEGACY_CLAIM_VAR, value: null });
    if (changes.length) await setEnv(target, changes);

    step('keys');
    if (!names.has('JWT_PRIVATE_KEY')) await setEnv(target, Object.entries(authKeys()).map(([name, value]) => ({ name, value })));

    step('claim');
    const code = randomBytes(32).toString('hex');
    await run(target, 'mutation', 'claim:mint', { hash: createHash('sha256').update(code).digest('hex'), confirm: false });

    step('signIn');
    const r = await signIn({ url: target.url, code });
    if (r === null) return null;
    return typeof r === 'string' ? r : t('shell.signIn.unfinished');
  } catch (e) {
    return clean(e);
  } finally {
    running = false;
  }
}
