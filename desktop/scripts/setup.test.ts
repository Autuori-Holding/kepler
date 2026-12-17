import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { claimCall, claimHash, claimTerminalProblem, confirmClaims, convexCommand, deploymentUrl, envNames, localDeployment, localSettings, missingSecrets, newClaimCode, nodeOk, options, parseEnv, pnpmCommand, POLL_MS, SECRETS } from './setup.mjs';

describe('setup', () => {
  it('needs Node 24 or newer', () => {
    expect(nodeOk('v24.0.0')).toBe(true);
    expect(nodeOk('25.1.2')).toBe(true);
    expect(nodeOk('v22.12.0')).toBe(false);
  });

  it('reads .env.local as the Convex CLI writes it', () => {
    const env = parseEnv('# Deployment used by `npx convex dev`\nCONVEX_DEPLOYMENT=dev:quiet-otter-123 # team: example\n\nVITE_CONVEX_URL=https://quiet-otter-123.convex.cloud\nexport QUOTED="a b"\n');
    expect(env).toEqual({ CONVEX_DEPLOYMENT: 'dev:quiet-otter-123', VITE_CONVEX_URL: 'https://quiet-otter-123.convex.cloud', QUOTED: 'a b' });
    expect(deploymentUrl(env)).toBe('https://quiet-otter-123.convex.cloud');
  });

  it('finds the URL of a self-hosted backend, or none', () => {
    expect(deploymentUrl({ CONVEX_SELF_HOSTED_URL: 'http://127.0.0.1:3210' })).toBe('http://127.0.0.1:3210');
    expect(deploymentUrl({})).toBeNull();
  });

  it('knows a deployment that runs only while convex dev runs', () => {
    expect(localDeployment({ CONVEX_DEPLOYMENT: 'anonymous:anonymous-kepler', VITE_CONVEX_URL: 'http://127.0.0.1:3210' })).toBe(true);
    expect(localDeployment({ CONVEX_DEPLOYMENT: 'local:local-example-kepler' })).toBe(true);
    expect(localDeployment({ CONVEX_DEPLOYMENT: 'dev:quiet-otter-123', VITE_CONVEX_URL: 'https://quiet-otter-123.convex.cloud' })).toBe(false);
    expect(localDeployment({ CONVEX_SELF_HOSTED_URL: 'http://127.0.0.1:3210' })).toBe(false);
    expect(localDeployment({})).toBe(false);
  });

  it('sets only the secrets the deployment is missing', () => {
    const names = envNames('KEPLER_ENCRYPTION_KEY\nGOOGLE_CLIENT_ID\n');
    expect(missingSecrets(names).map((s) => s.name)).toEqual(['FILE_PROXY_SECRET']);
    expect(missingSecrets(envNames('No environment variables set\n')).map((s) => s.name)).toEqual(['KEPLER_ENCRYPTION_KEY', 'FILE_PROXY_SECRET']);
  });

  it('lets only a local deployment reach private addresses, and leaves a value already set alone', () => {
    const local = { CONVEX_DEPLOYMENT: 'local:local-example-kepler', VITE_CONVEX_URL: 'http://127.0.0.1:3210' };
    expect(localSettings(local, envNames('KEPLER_ENCRYPTION_KEY\n'))).toEqual([{ name: 'KEPLER_ALLOW_PRIVATE_URLS', value: '1' }]);
    expect(localSettings({ CONVEX_DEPLOYMENT: 'anonymous:anonymous-kepler' }, new Set())).toEqual([{ name: 'KEPLER_ALLOW_PRIVATE_URLS', value: '1' }]);
    expect(localSettings(local, envNames('KEPLER_ALLOW_PRIVATE_URLS\n'))).toEqual([]);
    expect(localSettings({ CONVEX_DEPLOYMENT: 'dev:quiet-otter-123', VITE_CONVEX_URL: 'https://quiet-otter-123.convex.cloud' }, new Set())).toEqual([]);
    expect(localSettings({ CONVEX_SELF_HOSTED_URL: 'http://127.0.0.1:3210' }, new Set())).toEqual([]);
  });

  it('mints a new claim code only with --new-claim-code, on prod only with --prod, and confirms unless --no-confirm', () => {
    expect(options([])).toEqual({ newClaimCode: false, prod: false, confirm: true });
    expect(options(['--new-claim-code'])).toEqual({ newClaimCode: true, prod: false, confirm: true });
    expect(options(['--prod', '--new-claim-code', '--no-confirm'])).toEqual({ newClaimCode: true, prod: true, confirm: false });
    expect(claimCall('state', { id: 'k1' }, false)).toEqual(['run', 'claim:state', '{"id":"k1"}']);
    expect(claimCall('mint', { hash: 'ab', confirm: true }, true)).toEqual(['run', 'claim:mint', '{"hash":"ab","confirm":true}', '--prod']);
  });

  it('generates fresh secrets in the shapes the backend accepts, and never a claim code among them', () => {
    const byName = Object.fromEntries(SECRETS.map((s) => [s.name, s]));
    expect(Object.keys(byName)).toEqual(['KEPLER_ENCRYPTION_KEY', 'FILE_PROXY_SECRET']);
    expect(Buffer.from(byName.KEPLER_ENCRYPTION_KEY.make(), 'base64')).toHaveLength(32);
    expect(byName.FILE_PROXY_SECRET.make()).not.toBe(byName.FILE_PROXY_SECRET.make());
  });

  it('sends the deployment only the claim code’s SHA-256, never the code', () => {
    const code = newClaimCode();
    expect(code).toMatch(/^[0-9a-f]{64}$/);
    expect(claimHash(code)).toBe(createHash('sha256').update(code).digest('hex'));
    expect(claimHash(` ${code.toUpperCase()} `)).toBe(claimHash(code));
    const call = claimCall('mint', { hash: claimHash(code), confirm: true }, false).join(' ');
    expect(call).not.toContain(code);
  });

  it('shows a claim code only in a terminal, and needs one to type in unless --no-confirm', () => {
    expect(claimTerminalProblem({ stdoutTTY: true, stdinTTY: true, confirm: true })).toBeNull();
    expect(claimTerminalProblem({ stdoutTTY: false, stdinTTY: true, confirm: false })).toMatch(/only in a terminal/);
    expect(claimTerminalProblem({ stdoutTTY: true, stdinTTY: false, confirm: true })).toMatch(/--no-confirm/);
    expect(claimTerminalProblem({ stdoutTTY: true, stdinTTY: false, confirm: false })).toBeNull();
  });

  it('starts pnpm through Node from the script pnpm run names, never through a .cmd shim', () => {
    const js = 'C:\\Users\\ada\\AppData\\Local\\pnpm\\pnpm.cjs';
    expect(pnpmCommand(['install'], { npm_execpath: js }, 'win32')).toEqual([process.execPath, [js, 'install']]);
    expect(pnpmCommand(['dev'], { npm_execpath: '/corepack/pnpm/bin/pnpm.mjs' }, 'linux')).toEqual([process.execPath, ['/corepack/pnpm/bin/pnpm.mjs', 'dev']]);
    expect(pnpmCommand(['install'], { npm_execpath: 'C:\\pnpm\\pnpm.exe' }, 'win32')).toEqual(['C:\\pnpm\\pnpm.exe', ['install']]);
    expect(pnpmCommand(['install'], {}, 'darwin')).toEqual(['pnpm', ['install']]);
    expect(() => pnpmCommand(['install'], {}, 'win32')).toThrow(/pnpm run setup/);
  });

  it("starts the Convex CLI through Node from the convex package's own bin script", () => {
    const root = mkdtempSync(join(tmpdir(), 'kepler-setup-'));
    mkdirSync(join(root, 'node_modules', 'convex'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'convex', 'package.json'), JSON.stringify({ bin: { convex: 'bin/main.js' } }));
    expect(convexCommand(['dev', '--once'], root)).toEqual([process.execPath, [join(root, 'node_modules', 'convex', 'bin', 'main.js'), 'dev', '--once']]);
    const [node, [main]] = convexCommand([]);
    expect(node).toBe(process.execPath);
    expect(existsSync(main)).toBe(true);
  });

  it('runs pnpm and the Convex CLI without a shell on this platform', () => {
    const convex = spawnSync(...convexCommand(['--version']), { encoding: 'utf8' });
    expect(convex.error).toBeUndefined();
    expect(convex.stdout).toMatch(/\d+\.\d+\.\d+/);
    if (!process.env.npm_execpath && process.platform === 'win32') return;
    const pnpm = spawnSync(...pnpmCommand(['--version']), { encoding: 'utf8' });
    expect(pnpm.error).toBeUndefined();
    expect(pnpm.stdout).toMatch(/^\d+\.\d+\.\d+/);
  });

  describe('waiting for a sign-in with the claim code', () => {
    const at = Date.parse('2026-11-24T14:32:05Z');
    const req = (id: string, device = 'Ada’s MacBook Pro', check = '4821') => ({ id, device, platform: 'darwin', at, check, until: at + 180_000 });

    /** A deployment that answers with each state in turn (the last one repeats), and a terminal with the given answers. */
    function harness(states: unknown[], answers: (boolean | null)[]) {
      const lines: string[] = [], asked: { q: string; ms: number }[] = [], decided: [string, boolean][] = [], slept: number[] = [];
      let i = 0;
      const io = {
        state: async () => states[Math.min(i++, states.length - 1)],
        decide: async (id: string, approve: boolean) => (decided.push([id, approve]), approve ? 'approved' : 'declined'),
        ask: async (q: string, ms: number) => (asked.push({ q, ms }), answers.shift() ?? null),
        print: (l: string) => void lines.push(l),
        sleep: async (ms: number) => void slept.push(ms),
        now: () => at + 30_000,
      };
      return { io, lines, asked, decided, slept, out: () => lines.join('\n') };
    }

    it('shows the device’s name, platform, time and check number, and lets it in only after a yes', async () => {
      const h = harness([{ state: 'live', waiting: [] }, { state: 'live', waiting: [req('r1')] }, { state: 'live', waiting: [] }, { state: 'used', usedBy: { device: 'Ada’s MacBook Pro', platform: 'darwin' } }], [true]);
      expect(await confirmClaims(h.io)).toBe('used');
      expect(h.out()).toContain('Ada’s MacBook Pro (macOS) at');
      expect(h.out()).toContain('Check number      4821');
      expect(h.asked).toEqual([{ q: "Let it sign in as this Kepler's owner? [y/N] ", ms: 150_000 }]);
      expect(h.decided).toEqual([['r1', true]]);
      expect(h.out()).toMatch(/signed in as this Kepler's owner\. The claim code is used up/);
      expect(h.slept).toEqual([POLL_MS, POLL_MS]);
    });

    it('prints a device’s name as one short plain line, so escapes or look-alike text can’t fake the check number', async () => {
      const spoof = 'Ada’s Mac\x1b[2K\x1b[1A\rCheck number      ４８２１\u202e\u2028\x1b]0;kepler\x07' + ' '.repeat(60) + 'x'.repeat(60);
      const h = harness([{ state: 'live', waiting: [{ ...req('r1', spoof, '7305'), platform: 'win\x1b[31m32\nCheck number 1111' }] }, { state: 'used' }], [false]);
      await confirmClaims(h.io);
      const lines = h.out().split('\n');
      const at = lines.findIndex((l) => l.startsWith('Sign-in request'));
      expect(lines[at]).toMatch(/^Sign-in request {3}Ada’s Mac Check number 4821 x+… \(win32 Check…\) at /);
      expect(lines[at]!.length).toBeLessThanOrEqual(80);
      expect(lines[at + 1]).toBe('Check number      7305   (the device shows the same number)');
      expect(lines.filter((l) => l.startsWith('Check number'))).toHaveLength(1);
      expect(h.out()).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\u2028]/u);
    });

    it('declines on no, and on no answer before the request times out, then keeps waiting', async () => {
      const waiting = { state: 'live', waiting: [req('r1', 'Mallory’s Laptop', '1234'), req('r2')] };
      const h = harness([waiting, waiting, waiting, { state: 'live', waiting: [] }, { state: 'used' }], [false, null]);
      expect(await confirmClaims(h.io)).toBe('used');
      expect(h.decided).toEqual([['r1', false], ['r2', false]]);
      expect(h.out()).toMatch(/Declined\. The device was told/);
      expect(h.out()).toMatch(/No answer in time, so the request was declined/);
      expect(h.asked).toHaveLength(2);
    });

    it('asks about each request once, and stops when the code expires or a newer one replaces it', async () => {
      const waiting = { state: 'live', waiting: [req('r1')] };
      const h = harness([waiting, waiting, waiting, { state: 'expired', waiting: [] }], [false]);
      expect(await confirmClaims(h.io)).toBe('expired');
      expect(h.asked).toHaveLength(1);
      expect(h.out()).toMatch(/expired\. Run pnpm run setup -- --new-claim-code/);
      expect(await confirmClaims(harness([{ state: 'replaced', waiting: [] }], []).io)).toBe('replaced');
      expect(await confirmClaims(harness([{ state: 'live', expiresAt: at + 30_000, waiting: [req('r1')] }], []).io)).toBe('expired');
    });
  });
});
