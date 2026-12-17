import { EventEmitter } from 'node:events';
import { createHash, createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'dev:bright-otter-214|eyJ2MiI6IjQ1ZTQ0ZjNkMjQ4YjQ0NjRhZTk2ZTc0MjZiYjQxNWNiIn0=';
const URL_ = 'https://bright-otter-214.convex.cloud';

const forks: { path: string; args: string[]; env: Record<string, string> }[] = [];
let exitWith = { code: 0, said: '' };
vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  utilityProcess: {
    fork: (path: string, args: string[], opts: { env: Record<string, string> }) => {
      forks.push({ path, args, env: opts.env });
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
      setTimeout(() => {
        if (exitWith.said) child.stderr.emit('data', Buffer.from(exitWith.said));
        child.emit('exit', exitWith.code);
      }, 0);
      return child;
    },
  },
}));
const signIn = vi.fn(async (_: { url: string; code: string }) => null as string | null);
vi.mock('./session', () => ({ signIn: (input: { url: string; code: string }) => signIn(input) }));
vi.mock('node:fs', async (real) => ({ ...(await real<typeof import('node:fs')>()), existsSync: () => true }));

const { authKeys, cliEnv, failure, SECRETS, setUpDeployment } = await import('./deploySetup');

type Call = { url: string; auth: string; body: { path?: string; args?: unknown[]; changes?: { name: string; value: string | null }[] } };
let calls: Call[] = [];
let envNames: string[] = [];
beforeEach(() => {
  forks.length = 0;
  calls = [];
  envNames = [];
  exitWith = { code: 0, said: '' };
  signIn.mockClear();
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const call = { url: String(url), auth: String((init.headers as Record<string, string>).Authorization), body: JSON.parse(String(init.body)) };
    calls.push(call);
    const value = call.body.path === '_system/cli/queryEnvironmentVariables' ? envNames.map((name) => ({ name, value: 'x' })) : call.body.path === 'claim:mint' ? { id: 'c1' } : null;
    return new Response(JSON.stringify({ status: 'success', value }), { status: 200 });
  });
});

describe('setting a deployment up from a deploy key', () => {
  it('pushes with the key in the CLI’s environment only, then sets secrets and signing keys, mints a claim and signs in with it', async () => {
    const steps: string[] = [];
    expect(await setUpDeployment({ url: `${URL_}/`, key: ` ${KEY} ` }, (s) => steps.push(s))).toBeNull();
    expect(steps).toEqual(['push', 'secrets', 'keys', 'claim', 'signIn']);
    expect(forks).toHaveLength(1);
    expect(forks[0].args).toEqual(['deploy', '--yes', '--typecheck', 'disable', '--codegen', 'disable']);
    expect(forks[0].args.join(' ')).not.toContain('eyJ2');
    expect(forks[0].env.CONVEX_DEPLOY_KEY).toBe(KEY);
    expect(calls.every((c) => c.url.startsWith(`${URL_}/api/`) && c.auth === `Convex ${KEY}`)).toBe(true);
    const set = calls.flatMap((c) => c.body.changes ?? []).map((c) => c.name);
    expect(set).toEqual(['KEPLER_ENCRYPTION_KEY', 'FILE_PROXY_SECRET', 'JWT_PRIVATE_KEY', 'JWKS']);
    const mint = calls.find((c) => c.body.path === 'claim:mint')!.body.args![0] as { hash: string; confirm: boolean };
    const { url, code } = signIn.mock.calls[0][0];
    expect(url).toBe(URL_);
    expect(mint).toEqual({ hash: createHash('sha256').update(code.trim().toLowerCase()).digest('hex'), confirm: false });
    expect(JSON.stringify(calls)).not.toContain(code);
  });

  it('keeps every secret and signing key the deployment already has, and drops a plain claim code', async () => {
    envNames = ['KEPLER_ENCRYPTION_KEY', 'FILE_PROXY_SECRET', 'JWT_PRIVATE_KEY', 'JWKS', 'KEPLER_CLAIM_CODE'];
    expect(await setUpDeployment({ url: URL_, key: KEY }, () => undefined)).toBeNull();
    expect(calls.flatMap((c) => c.body.changes ?? [])).toEqual([{ name: 'KEPLER_CLAIM_CODE', value: null }]);
  });

  it('checks the key against the URL before anything runs', async () => {
    expect(await setUpDeployment({ url: URL_, key: 'dev:quiet-fox-9|abc' }, () => undefined)).toMatch(/quiet-fox-9/);
    expect(await setUpDeployment({ url: URL_, key: 'nonsense' }, () => undefined)).toMatch(/doesn’t look like a deploy key/);
    expect(forks).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it('says why a push failed, with the key taken out, and runs nothing after it', async () => {
    exitWith = { code: 1, said: `✖ Error fetching POST https://api.convex.dev/api/deployment/url_for_key 401 Unauthorized: InvalidDeployKey ${KEY}` };
    const why = await setUpDeployment({ url: URL_, key: KEY }, () => undefined);
    expect(why).toMatch(/didn’t accept that key/);
    expect(why).not.toContain('eyJ2');
    expect(calls).toHaveLength(0);
    expect(signIn).not.toHaveBeenCalled();
  });

  it('tells a network failure from a refused key and anything else, never quoting a key', () => {
    expect(failure('TypeError: fetch failed (ENOTFOUND api.convex.dev)')).toMatch(/Couldn’t reach Convex/);
    expect(failure('403 Forbidden: this key does not have permission to set environment variables')).toMatch(/isn’t allowed/);
    expect(failure('✖ Schema validation failed\n  Document in table tasks')).toBe('Setup stopped: Document in table tasks');
  });
});

describe('the CLI environment', () => {
  it('drops the app’s own Convex and Node settings and names only the target deployment', () => {
    const base = { PATH: '/bin', CONVEX_DEPLOYMENT: 'prod:other', CONVEX_DEPLOY_KEY: 'prod:other|zzz', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1' };
    expect(cliEnv({ kind: 'cloud', url: URL_, name: 'bright-otter-214', key: KEY }, base)).toEqual({ PATH: '/bin', CONVEX_DEPLOY_KEY: KEY });
    expect(cliEnv({ kind: 'selfHosted', url: 'http://127.0.0.1:3210', key: 'n|k' }, base)).toEqual({ PATH: '/bin', CONVEX_SELF_HOSTED_URL: 'http://127.0.0.1:3210', CONVEX_SELF_HOSTED_ADMIN_KEY: 'n|k' });
  });
});

describe('what setup creates', () => {
  it('makes the same secrets as pnpm run setup', () => {
    const setup = readFileSync(join(import.meta.dirname, '../../scripts/setup.mjs'), 'utf8');
    expect(SECRETS.map((s) => s.name)).toEqual([...setup.matchAll(/\{ name: '(\w+)', make:/g)].map((m) => m[1]));
    expect(Buffer.from(SECRETS[0].make(), 'base64')).toHaveLength(32);
    expect(SECRETS[1].make()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('makes Convex Auth signing keys the way pnpm auth:keys does: a one-line PEM and its public JWKS', () => {
    const { JWT_PRIVATE_KEY, JWKS } = authKeys();
    expect(JWT_PRIVATE_KEY).toMatch(/^-----BEGIN PRIVATE KEY----- \S+( \S+)* -----END PRIVATE KEY-----$/);
    const jwk = JSON.parse(JWKS).keys[0];
    expect(jwk).toMatchObject({ use: 'sig', alg: 'RS256', kty: 'RSA' });
    const pub = createPublicKey(JWT_PRIVATE_KEY.replace(/ (?!PRIVATE|KEY)/g, '\n').replace('-----BEGIN\nPRIVATE', '-----BEGIN PRIVATE')).export({ format: 'jwk' });
    expect(pub.n).toBe(jwk.n);
  });
});
