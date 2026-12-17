// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { CLAIM_TTL, CONFIRM_TTL, MAX_WAITING, claimWait, type ClaimWait } from '../src/shared/claim';
import { claimHash } from './claim';
import { MAX_MISSES, normalizeCode, PAIR_REFUSED, PAIR_UPDATE } from './pairing';
import schema from './schema';
import { slow } from '../scripts/testTimeout';

const modules = import.meta.glob('./**/*.ts');
const task = { title: 'x', status: 'todo' as const, priority: 0, tags: [], length: 45, notes: '', link: '' };

let jwtKey = '';
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', (pair as CryptoKeyPair).privateKey)) as ArrayBuffer);
  jwtKey = `-----BEGIN PRIVATE KEY----- ${btoa(String.fromCharCode(...der))} -----END PRIVATE KEY-----`;
});

type Deployment = ReturnType<typeof convexTest>;
type T = ReturnType<Deployment['withIdentity']>;

/** Mints a claim code the way pnpm run setup does: only its hash reaches the deployment. `confirm` false is --no-confirm. */
const mint = async (t: Deployment, code: string, confirm = false) => t.mutation(internal.claim.mint, { hash: await claimHash(code), confirm });

/** A deployment with Convex Auth's signing key, a --no-confirm claim code `claimCode` (none when omitted), and KEPLER_DEV_OPEN off. */
async function deployment(claimCode?: string): Promise<Deployment> {
  vi.stubEnv('JWT_PRIVATE_KEY', jwtKey);
  vi.stubEnv('KEPLER_DEV_OPEN', '');
  const t = convexTest(schema, modules);
  if (claimCode) await mint(t, claimCode);
  return t;
}

/** Signs a device in with a code, the one way in. */
async function signIn(t: T, code: string, params: Record<string, string> = {}) {
  const r = await t.action(api.auth.signIn, { provider: 'code', params: { code, ...params } });
  const token = r.tokens?.token;
  if (!token) throw new Error('no tokens');
  const subject = (JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { sub: string }).sub;
  return { as: t.withIdentity({ subject }), subject, refreshToken: r.tokens!.refreshToken };
}

/** Starts pairing on a signed-in device, with its own refresh token as the proof only its sign-in holds. */
const pair = (d: { as: T; refreshToken: string }) => d.as.mutation(api.pairing.start, { refreshToken: d.refreshToken });

/** One query, one mutation and one action, the three wrappers; resolves when all three ran. */
async function uses(t: T) {
  await t.mutation(api.data.init, {});
  await t.mutation(api.tasks.create, { task });
  expect((await t.query(api.data.snapshot, {})).tasks.length).toBeGreaterThan(0);
  expect(await t.action(api.voice.transcribe, { audio: new ArrayBuffer(0), mimeType: 'audio/wav' })).toEqual({ ok: false, code: 'empty_transcript' });
}

async function refused(t: T, message: RegExp, args: Record<string, unknown> = {}) {
  await expect(t.query(api.data.snapshot, args as never)).rejects.toThrow(message);
  await expect(t.mutation(api.tasks.create, { ...args, task } as never)).rejects.toThrow(message);
  await expect(t.action(api.voice.transcribe, { ...args, audio: new ArrayBuffer(0), mimeType: 'audio/wav' } as never)).rejects.toThrow(message);
}

const SIGN_IN = /^Sign in to Kepler/;
const WRONG = /didn’t work/;
const CLAIM = 'claim-1234';

const count = (t: T, table: 'users' | 'owner' | 'authSessions' | 'pairings' | 'claimRequests' | 'signIns') => t.run(async (ctx) => (await ctx.db.query(table).collect()).length);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the claim code', () => {
  it('creates the owner on the first device and signs it in, with no email or password', async () => {
    const t = await deployment(CLAIM);
    expect(await t.query(api.account.status, {})).toEqual({ hasOwner: false, signedIn: false, claimNeedsCode: true });
    await refused(t, SIGN_IN);
    await expect(signIn(t, '')).rejects.toThrow(/claim code/);
    await expect(signIn(t, 'claim-123')).rejects.toThrow(/claim code/);
    expect(await count(t, 'users')).toBe(0);

    const { as } = await signIn(t, ` ${CLAIM} `, { name: 'Ada Lovelace' });
    expect(await as.query(api.account.status, {})).toEqual({ hasOwner: true, signedIn: true, claimNeedsCode: true });
    expect(await t.query(api.account.status, {})).toMatchObject({ hasOwner: true, signedIn: false });
    await uses(as);
    const users = await t.run((ctx) => ctx.db.query('users').collect());
    expect(users.map((u) => ({ email: u.email, name: u.name }))).toEqual([{ email: undefined, name: 'Ada Lovelace' }]);
    await refused(t, SIGN_IN);
  });

  it('works once: the same value is refused after it made the owner, and never makes a second owner', async () => {
    const t = await deployment(CLAIM);
    await signIn(t, CLAIM);
    await expect(signIn(t, CLAIM)).rejects.toThrow(WRONG);
    await expect(signIn(t, 'something else')).rejects.toThrow(WRONG);
    expect([await count(t, 'users'), await count(t, 'owner'), await count(t, 'authSessions')]).toEqual([1, 1, 1]);
  });

  it('never lets wrong claim codes lock the owner out: the right one still claims after 25 wrong ones in a minute', async () => {
    const t = await deployment(CLAIM);
    for (let i = 0; i < 25; i++) await expect(signIn(t, `guess-${i}`)).rejects.toThrow(/claim code that pnpm run setup printed/);
    expect([await count(t, 'owner'), await count(t, 'authSessions')]).toEqual([0, 0]);
    await uses((await signIn(t, CLAIM)).as);
    expect(await count(t, 'owner')).toBe(1);
  }, slow(60_000));

  it('a re-minted claim code signs a new device in as the existing owner, once, without signing the others out', async () => {
    const t = await deployment(CLAIM);
    const first = await signIn(t, CLAIM);
    await first.as.mutation(api.tasks.create, { task });
    await mint(t, 'claim-5678');
    const recovered = await signIn(t, 'claim-5678');
    expect(recovered.subject.split('|')[0]).toBe(first.subject.split('|')[0]);
    expect((await recovered.as.query(api.data.snapshot, {})).tasks.length).toBe(1);
    await uses(first.as);
    await expect(signIn(t, 'claim-5678')).rejects.toThrow(WRONG);
    expect([await count(t, 'users'), await count(t, 'owner'), await count(t, 'authSessions')]).toEqual([1, 1, 2]);
  });

  it('ignores a plain KEPLER_CLAIM_CODE an older Kepler left on the deployment: it claims nothing, owner or not', async () => {
    const t = await deployment();
    vi.stubEnv('KEPLER_CLAIM_CODE', 'legacy-claim');
    expect(await t.query(api.account.status, {})).toEqual({ hasOwner: false, signedIn: false, claimNeedsCode: true });
    await expect(signIn(t, 'legacy-claim')).rejects.toThrow(/--new-claim-code/);
    await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', { email: 'owner@example.com' });
      await ctx.db.insert('owner', { userId, at: Date.now() });
    });
    await expect(signIn(t, 'legacy-claim')).rejects.toThrow(WRONG);
    expect(await count(t, 'authSessions')).toBe(0);
  });

  it('can’t be claimed without a claim code on the deployment, and answers as if one were minted', async () => {
    const t = await deployment();
    expect(await t.query(api.account.status, {})).toEqual({ hasOwner: false, signedIn: false, claimNeedsCode: true });
    const none = await signIn(t, 'anything').catch((e: Error) => e.message);
    await expect(signIn(t, '')).rejects.toThrow(/--new-claim-code/);
    await mint(t, 'claim-1234');
    expect(await t.query(api.account.status, {})).toEqual({ hasOwner: false, signedIn: false, claimNeedsCode: true });
    expect(await signIn(t, 'anything').catch((e: Error) => e.message)).toBe(none);
    expect(await count(t, 'owner')).toBe(0);
  });

  it('answers the site root with a plain 404 that names nothing', async () => {
    const t = await deployment();
    const res = await t.fetch('/');
    expect(res.status).toBe(404);
    expect(await res.text()).not.toMatch(/Kepler|planner/i);
  });

  it('lets an open development deployment on a local backend be claimed without a code', async () => {
    const t = await deployment();
    vi.stubEnv('KEPLER_DEV_OPEN', '1');
    const { as } = await signIn(t, '');
    expect(await as.query(api.account.status, {})).toMatchObject({ hasOwner: true, signedIn: true });
  });

  it('never opens the claim on a cloud deployment, KEPLER_DEV_OPEN or not', async () => {
    const t = await deployment();
    vi.stubEnv('KEPLER_DEV_OPEN', '1');
    vi.stubEnv('CONVEX_CLOUD_URL', 'https://happy-otter-123.convex.cloud');
    await expect(signIn(t, '')).rejects.toThrow(/--new-claim-code/);
    expect(await count(t, 'owner')).toBe(0);
  });
});

describe('pairing codes', () => {
  it('a signed-in device shows a code, and another device signs in with it once', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    await expect(t.mutation(api.pairing.start, { refreshToken: mac.refreshToken })).rejects.toThrow(SIGN_IN);
    const { code, expiresAt } = await pair(mac);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(expiresAt - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(await mac.as.query(api.pairing.live, {})).toEqual({ expiresAt });
    expect(JSON.stringify(await t.run((ctx) => ctx.db.query('pairings').collect()))).not.toContain(code.replace('-', ''));

    const phone = await signIn(t, ` ${code.toLowerCase().replace('-', ' ')} `);
    await uses(phone.as);
    expect(phone.subject.split('|')[0]).toBe(mac.subject.split('|')[0]);
    expect(await mac.as.query(api.pairing.live, {})).toBeNull();
    await expect(signIn(t, code)).rejects.toThrow(WRONG);
    expect(await count(t, 'authSessions')).toBe(2);
  });

  it('a paired device can pair the next one', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const phone = await signIn(t, (await pair(mac)).code);
    const pc = await signIn(t, (await pair(phone)).code);
    await uses(pc.as);
  });

  it('expires after 10 minutes', async () => {
    vi.useFakeTimers();
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const { code } = await pair(mac);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    await expect(signIn(t, code)).rejects.toThrow(WRONG);
    expect(await count(t, 'pairings')).toBe(0);
  });

  it('a new code replaces the old one, and cancelling ends it', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const first = await pair(mac);
    const second = await pair(mac);
    await expect(signIn(t, first.code)).rejects.toThrow(WRONG);
    await mac.as.mutation(api.pairing.cancel, {});
    await expect(signIn(t, second.code)).rejects.toThrow(WRONG);
    expect(await mac.as.query(api.pairing.live, {})).toBeNull();
  });

  it('dies on the 5th wrong guess, and wrong guesses with no live code count against nothing', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    for (let i = 0; i < 6; i++) await expect(signIn(t, 'ZZZZ-ZZZZ')).rejects.toThrow(WRONG);
    const { code } = await pair(mac);
    for (let i = 0; i < 4; i++) await expect(signIn(t, i % 2 ? '2222-2222' : '0000-0000')).rejects.toThrow(WRONG);
    expect(await t.run(async (ctx) => (await ctx.db.query('pairings').first())?.misses)).toBe(4);
    await expect(signIn(t, '1111-1111')).rejects.toThrow(WRONG);
    expect(await count(t, 'pairings')).toBe(0);
    await expect(signIn(t, code)).rejects.toThrow(WRONG);

    const next = await pair(mac);
    await expect(signIn(t, 'ZZZZ-ZZZZ')).rejects.toThrow(WRONG);
    await uses((await signIn(t, next.code)).as);
  });

  it('counts only well-formed guesses: typos, stray letters and claim codes never touch the live code', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const { code } = await pair(mac);
    const minted = 'a3'.repeat(32);
    const junk = ['', 'nope', '1234567', '123456789', 'ZZZZ-ZZZZ-Z', 'UUUU-UUUU', 'ABCD_EFGH', 'ÄBCD-EFGH', CLAIM, minted, minted.slice(0, 9)];
    expect(junk.length).toBeGreaterThan(MAX_MISSES);
    for (const typed of junk) await expect(signIn(t, typed)).rejects.toThrow(WRONG);
    expect(await t.run(async (ctx) => (await ctx.db.query('pairings').first())?.misses)).toBe(0);
    await uses((await signIn(t, code)).as);
  });

  it('still dies after MAX_MISSES well-formed wrong guesses, however many malformed ones came between', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const { code } = await pair(mac);
    const wrong = code === 'ABCD-EFGH' ? 'ABCD-EFGJ' : 'abcd efgh';
    for (let i = 0; i < MAX_MISSES - 1; i++) {
      await expect(signIn(t, wrong)).rejects.toThrow(WRONG);
      await expect(signIn(t, 'nope')).rejects.toThrow(WRONG);
    }
    expect(await t.run(async (ctx) => (await ctx.db.query('pairings').first())?.misses)).toBe(MAX_MISSES - 1);
    await expect(signIn(t, wrong)).rejects.toThrow(WRONG);
    expect(await count(t, 'pairings')).toBe(0);
    await expect(signIn(t, code)).rejects.toThrow(WRONG);
  });

  it('reads a typed code without caring about case, spaces or dashes, with I and L as 1 and O as 0', () => {
    expect(normalizeCode(' io-ab l0cd ')).toBe('10AB10CD');
  });
});

describe('starting pairing takes the session’s refresh token', () => {
  it('refuses a device that sends none, as a Kepler from before the proof does, and says to update', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    await expect(mac.as.mutation(api.pairing.start, {})).rejects.toThrow(PAIR_UPDATE);
    await expect(mac.as.mutation(api.pairing.start, { refreshToken: '' })).rejects.toThrow(PAIR_UPDATE);
    expect(await count(t, 'pairings')).toBe(0);
  });

  it('refuses another session’s refresh token, and one that doesn’t parse', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const phone = await signIn(t, (await pair(mac)).code);
    const [phoneTokenId] = phone.refreshToken.split('|');
    const macSession = mac.subject.split('|')[1];
    for (const refreshToken of [phone.refreshToken, `${phoneTokenId}|${macSession}`, 'garbage', `${mac.refreshToken}|x`, `|${macSession}`, `nope|${macSession}`]) {
      await expect(mac.as.mutation(api.pairing.start, { refreshToken })).rejects.toThrow(PAIR_REFUSED);
    }
    await expect(phone.as.mutation(api.pairing.start, { refreshToken: mac.refreshToken })).rejects.toThrow(PAIR_REFUSED);
    expect(await count(t, 'pairings')).toBe(0);
  });

  it('refuses an expired refresh token', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const id = mac.refreshToken.split('|')[0] as Id<'authRefreshTokens'>;
    await t.run((ctx) => ctx.db.patch(id, { expirationTime: Date.now() - 1 }));
    await expect(pair(mac)).rejects.toThrow(PAIR_REFUSED);
    expect(await count(t, 'pairings')).toBe(0);
  });

  it('accepts the session’s own token without spending it, so it still refreshes', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const id = mac.refreshToken.split('|')[0] as Id<'authRefreshTokens'>;
    const before = await t.run((ctx) => ctx.db.get(id));
    const { code } = await pair(mac);
    expect(await t.run((ctx) => ctx.db.get(id))).toEqual(before);
    expect((await t.action(api.auth.signIn, { refreshToken: mac.refreshToken })).tokens?.token).toBeTruthy();
    await uses((await signIn(t, code)).as);
  });

  it('refuses a session that was signed out, even with its own token', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const phone = await signIn(t, (await pair(mac)).code);
    await mac.as.mutation(api.account.signOutDevice, { id: phone.subject.split('|')[1] as Id<'authSessions'> });
    await expect(pair(phone)).rejects.toThrow(SIGN_IN);
  });
});

describe('devices', () => {
  it('a signed-out session stops working', async () => {
    const t = await deployment(CLAIM);
    const { as } = await signIn(t, CLAIM);
    await uses(as);
    await as.action(api.auth.signOut, {});
    expect(await as.query(api.account.status, {})).toMatchObject({ signedIn: false });
    await refused(as, SIGN_IN);
  });

  it('signing a device out from Devices refuses its next call at once', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const phone = await signIn(t, (await pair(mac)).code);
    const id = phone.subject.split('|')[1] as Id<'authSessions'>;
    await mac.as.mutation(api.account.signOutDevice, { id });
    await refused(phone.as, SIGN_IN);
    await uses(mac.as);
  });

  it('signs out every other device and keeps this one', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM);
    const phone = await signIn(t, (await pair(mac)).code);
    const pc = await signIn(t, (await pair(mac)).code);
    expect(await mac.as.query(api.account.devices, {})).toHaveLength(3);
    expect(await mac.as.mutation(api.account.signOutOtherDevices, {})).toBe(2);
    await refused(phone.as, SIGN_IN);
    await refused(pc.as, SIGN_IN);
    await uses(mac.as);
    expect(await mac.as.query(api.account.devices, {})).toHaveLength(1);
  });

  it('an identity that is not the owner is refused, even with a live session', async () => {
    const t = await deployment(CLAIM);
    await signIn(t, CLAIM);
    const subject = await t.run(async (ctx) => {
      const userId = await ctx.db.insert('users', { email: 'intruder@example.com' });
      const sessionId = await ctx.db.insert('authSessions', { userId, expirationTime: Date.now() + 3_600_000 });
      return `${userId}|${sessionId}`;
    });
    const intruder = t.withIdentity({ subject });
    expect(await intruder.query(api.account.status, {})).toMatchObject({ signedIn: false });
    await refused(intruder, SIGN_IN);
  });
});

/** A first sign-in with a claim code that waits for the owner: the ClaimWait it fails with. */
async function waits(t: T, code: string, params: Record<string, string> = {}): Promise<ClaimWait> {
  const e = await t.action(api.auth.signIn, { provider: 'code', params: { code, ...params } }).then(
    () => null,
    (err: unknown) => err,
  );
  const w = claimWait(e);
  if (!w) throw new Error(`expected a ClaimWait, got ${String(e)}`);
  return w;
}

const MAC = { device: 'Ada’s MacBook Pro', platform: 'darwin' };
const PHONE = { device: 'Ada’s phone', platform: 'ios' };
const STRANGER = { device: 'Ada’s MacBook Pro', platform: 'darwin' };

describe('claim code expiry and storage', () => {
  it('lasts an hour from when it was minted, and an expired one isn’t counted as a wrong guess', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-24T12:00:00Z'), toFake: ['Date'] });
    const t = await deployment(CLAIM);
    vi.setSystemTime(Date.parse('2026-11-24T12:00:00Z') + CLAIM_TTL);
    await expect(signIn(t, CLAIM)).rejects.toThrow(/expired.*--new-claim-code/);
    expect([await count(t, 'owner'), await count(t, 'authSessions')]).toEqual([0, 0]);

    await mint(t, 'claim-5678');
    vi.setSystemTime(Date.parse('2026-11-24T12:00:00Z') + 2 * CLAIM_TTL - 1);
    await signIn(t, 'claim-5678');
    expect(await count(t, 'owner')).toBe(1);
  });

  it('keeps only the SHA-256 and the time it was minted, never the code, through a whole confirmed claim', async () => {
    const code = 'f00d'.repeat(16);
    const t = await deployment();
    await mint(t, code, true);
    const rows = await t.run((ctx) => ctx.db.query('claims').collect());
    expect(rows.map(({ hash, mintedAt, confirm }) => ({ hash, minted: typeof mintedAt, confirm }))).toEqual([{ hash: await claimHash(code), minted: 'number', confirm: true }]);
    const wait = await waits(t, code.toUpperCase(), MAC);
    const [req] = (await t.query(internal.claim.state, { id: rows[0]._id })).waiting;
    await t.mutation(internal.claim.decide, { id: req.id, approve: true });
    await signIn(t, code, { ...MAC, request: wait.request });
    const everything = await t.run(async (ctx) => {
      const tables = ['claims', 'claimRequests', 'owner', 'users', 'signIns', 'authSessions', 'authAccounts', 'devices', 'pairings'] as const;
      return JSON.stringify(await Promise.all(tables.map((name) => ctx.db.query(name).collect())));
    });
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(code.toUpperCase());
    expect(everything).not.toContain(wait.request);
  });

  it('only takes a hash to mint, so the code can’t reach the deployment by mistake, and a new code replaces the old one', async () => {
    const t = await deployment();
    await expect(t.mutation(internal.claim.mint, { hash: CLAIM, confirm: true })).rejects.toThrow(/SHA-256/);
    await mint(t, CLAIM);
    await mint(t, 'claim-5678');
    await expect(signIn(t, CLAIM)).rejects.toThrow(/claim code that pnpm run setup printed/);
    await signIn(t, 'claim-5678');
  });
});

describe('confirming a claim in the setup terminal', () => {
  async function confirmable(code = CLAIM) {
    const t = await deployment();
    const { id } = await mint(t, code, true);
    return { t, id, state: () => t.query(internal.claim.state, { id }) };
  }

  it('an unconfirmed claim makes no owner, user or session, however often the device asks', async () => {
    const { t, state } = await confirmable();
    expect(await t.query(api.account.status, {})).toEqual({ hasOwner: false, signedIn: false, claimNeedsCode: true });
    const wait = await waits(t, CLAIM, MAC);
    expect(wait).toMatchObject({ kind: 'confirm', check: expect.stringMatching(/^\d{4}$/) });
    expect(wait.until - Date.now()).toBeGreaterThan(CONFIRM_TTL - 5000);
    expect(await waits(t, CLAIM, { ...MAC, request: wait.request })).toMatchObject({ request: wait.request, check: wait.check });
    await expect(signIn(t, CLAIM, { ...MAC, request: 'f'.repeat(64) })).rejects.toThrow(/used or replaced/);
    await expect(signIn(t, 'wrong', { ...MAC, request: wait.request })).rejects.toThrow(/claim code that pnpm run setup printed/);
    expect([await count(t, 'users'), await count(t, 'owner'), await count(t, 'authSessions'), await count(t, 'signIns')]).toEqual([0, 0, 0, 0]);
    expect(await t.query(api.claim.request, { request: wait.request })).toBe('waiting');
    const s = await state();
    expect(s).toMatchObject({ state: 'live', approved: 0 });
    expect(s.waiting.map(({ device, platform, check }) => ({ device, platform, check }))).toEqual([{ ...MAC, check: wait.check }]);
  });

  it('keeps a device’s name and platform as one plain line, so they can’t redraw the setup prompt or a sign-in notice', async () => {
    const { t, state } = await confirmable();
    const spoof = 'Ada’s Mac\x1b[2K\x1b[1A\rCheck number      ４８２１\u202e\u200b\x1b]0;kepler\x07  ' + 'x'.repeat(80);
    await waits(t, CLAIM, { device: spoof, platform: 'darwin\nCheck number 1234' });
    const [req] = (await state()).waiting;
    expect(req.device).toBe(`Ada’s Mac Check number 4821 ${'x'.repeat(64 - 'Ada’s Mac Check number 4821 '.length)}`);
    expect(req.platform).toBe('darwin Check number 1234');
    expect(req.device + req.platform).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  it('signs the device in once the owner says yes, and the code then works no more', async () => {
    const { t, state } = await confirmable();
    const wait = await waits(t, CLAIM, { ...MAC, name: 'Ada Lovelace' });
    const [req] = (await state()).waiting;
    expect(await t.mutation(internal.claim.decide, { id: req.id, approve: true })).toBe('approved');
    expect(await t.query(api.claim.request, { request: wait.request })).toBe('approved');
    expect(await count(t, 'authSessions')).toBe(0);
    const { as } = await signIn(t, CLAIM, { ...MAC, name: 'Ada Lovelace', request: wait.request });
    await uses(as);
    expect(await state()).toMatchObject({ state: 'used', usedBy: MAC });
    expect(await t.query(api.claim.request, { request: wait.request })).toBe('gone');
    await expect(signIn(t, CLAIM, { ...MAC, request: wait.request })).rejects.toThrow(WRONG);
    expect([await count(t, 'owner'), await count(t, 'authSessions'), await count(t, 'claimRequests')]).toEqual([1, 1, 0]);
  });

  it('a declined claim never signs in, and the device is told', async () => {
    const { t, state } = await confirmable();
    const wait = await waits(t, CLAIM, STRANGER);
    const [req] = (await state()).waiting;
    expect(await t.mutation(internal.claim.decide, { id: req.id, approve: false })).toBe('declined');
    expect(await t.mutation(internal.claim.decide, { id: req.id, approve: true })).toBe('declined');
    expect(await t.query(api.claim.request, { request: wait.request })).toBe('declined');
    await expect(signIn(t, CLAIM, { ...STRANGER, request: wait.request })).rejects.toThrow(/declined on the computer running setup/);
    expect([await count(t, 'owner'), await count(t, 'authSessions')]).toEqual([0, 0]);
    expect((await state()).waiting).toEqual([]);
  });

  it('a request nobody answers times out, and the owner can’t approve it late', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-11-24T12:00:00Z'), toFake: ['Date'] });
    const { t, state } = await confirmable();
    const wait = await waits(t, CLAIM, MAC);
    const [req] = (await state()).waiting;
    vi.setSystemTime(Date.parse('2026-11-24T12:00:00Z') + CONFIRM_TTL);
    expect((await state()).waiting).toEqual([]);
    expect(await t.query(api.claim.request, { request: wait.request })).toBe('expired');
    expect(await t.mutation(internal.claim.decide, { id: req.id, approve: true })).toBe('expired');
    await expect(signIn(t, CLAIM, { ...MAC, request: wait.request })).rejects.toThrow(/in time/);
    expect(await count(t, 'authSessions')).toBe(0);
  });

  it('lets only a few requests wait at once, and a device that cancels takes its request back', async () => {
    const { t, state } = await confirmable();
    const waits5 = [];
    for (let i = 0; i < MAX_WAITING; i++) waits5.push(await waits(t, CLAIM, { device: `Device ${i}`, platform: 'linux' }));
    await expect(signIn(t, CLAIM, MAC)).rejects.toThrow(/Too many sign-ins are waiting/);
    await t.mutation(api.claim.withdraw, { request: waits5[0].request });
    expect((await state()).waiting).toHaveLength(MAX_WAITING - 1);
    expect(await t.query(api.claim.request, { request: waits5[0].request })).toBe('gone');
    await waits(t, CLAIM, MAC);
  });

  it('a request made with one claim code can’t finish a sign-in with the next', async () => {
    const { t, state } = await confirmable();
    const wait = await waits(t, CLAIM, MAC);
    await t.mutation(internal.claim.decide, { id: (await state()).waiting[0].id, approve: true });
    await mint(t, 'claim-5678', true);
    await expect(signIn(t, 'claim-5678', { ...MAC, request: wait.request })).rejects.toThrow(/used or replaced/);
    expect(await count(t, 'authSessions')).toBe(0);
  });

  it('recovery with a new claim code waits for the owner too, and signs in as the existing owner', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM, MAC);
    const { id } = await mint(t, 'claim-5678', true);
    const wait = await waits(t, 'claim-5678', PHONE);
    expect(await count(t, 'authSessions')).toBe(1);
    await t.mutation(internal.claim.decide, { id: (await t.query(internal.claim.state, { id })).waiting[0].id, approve: true });
    const phone = await signIn(t, 'claim-5678', { ...PHONE, request: wait.request });
    expect(phone.subject.split('|')[0]).toBe(mac.subject.split('|')[0]);
    expect((await mac.as.query(api.account.signIns, {})).map((n) => ({ device: n.device, via: n.via }))).toEqual([{ device: PHONE.device, via: 'claim' }]);
  });

  it('wrong claim codes make no request, and never stop the right one from asking the owner', async () => {
    const { t } = await confirmable();
    for (let i = 0; i < 25; i++) await expect(signIn(t, `guess-${i}`)).rejects.toThrow(/claim code that pnpm run setup printed/);
    expect(await count(t, 'claimRequests')).toBe(0);
    await waits(t, CLAIM, MAC);
    expect(await count(t, 'claimRequests')).toBe(1);
  }, slow(60_000));

  it('--no-confirm signs the first device straight in, within the hour', async () => {
    const t = await deployment();
    await mint(t, CLAIM, false);
    await uses((await signIn(t, CLAIM, MAC)).as);
    expect(await count(t, 'claimRequests')).toBe(0);
  });
});

describe('new sign-in notices', () => {
  it('tells every device signed in before it, never the device that signed in, until each dismisses it', async () => {
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM, MAC);
    expect(await mac.as.query(api.account.signIns, {})).toEqual([]);
    const phone = await signIn(t, (await pair(mac)).code, PHONE);
    expect(await phone.as.query(api.account.signIns, {})).toEqual([]);
    const onMac = await mac.as.query(api.account.signIns, {});
    expect(onMac.map(({ device, platform, via }) => ({ device, platform, via }))).toEqual([{ ...PHONE, via: 'pairing' }]);

    const pc = await signIn(t, (await pair(phone)).code, { device: 'Ada’s ThinkPad', platform: 'linux' });
    expect((await mac.as.query(api.account.signIns, {})).map((n) => n.device)).toEqual(['Ada’s ThinkPad', PHONE.device]);
    expect((await phone.as.query(api.account.signIns, {})).map((n) => n.device)).toEqual(['Ada’s ThinkPad']);
    expect(await pc.as.query(api.account.signIns, {})).toEqual([]);

    await mac.as.mutation(api.account.seenSignIns, { upTo: onMac[0].at });
    expect((await mac.as.query(api.account.signIns, {})).map((n) => n.device)).toEqual(['Ada’s ThinkPad']);
    await mac.as.mutation(api.account.nameDevice, { name: 'Ada’s MacBook Pro' });
    expect((await mac.as.query(api.account.devices, {})).find((d) => d.current)?.name).toBe('Ada’s MacBook Pro');
    await phone.as.mutation(api.account.seenSignIns, { upTo: Date.now() });
    expect(await phone.as.query(api.account.signIns, {})).toEqual([]);
    await expect(t.query(api.account.signIns, {})).rejects.toThrow(SIGN_IN);
  });

  it('pushes it to the phones of the devices already signed in, not to the new device’s own', async () => {
    const sent: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      sent.push(...(JSON.parse(String(init?.body)) as unknown[]));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    });
    const t = await deployment(CLAIM);
    const mac = await signIn(t, CLAIM, MAC);
    const phone = await signIn(t, (await pair(mac)).code, PHONE);
    await phone.as.mutation(api.push.register, { token: 'ExponentPushToken[phone]', name: 'Ada’s phone' });
    const ipad = await signIn(t, (await pair(mac)).code, { device: 'Ada’s iPad', platform: 'ios' });
    await ipad.as.mutation(api.push.register, { token: 'ExponentPushToken[ipad]', name: 'Ada’s iPad' });
    const [note] = await mac.as.query(api.account.signIns, {});
    sent.length = 0;
    expect(await t.action(internal.push.signInNotice, { id: note.id as Id<'signIns'> })).toBe(1);
    expect(sent).toEqual([
      { to: ['ExponentPushToken[phone]'], title: 'New sign-in to Kepler', body: 'Ada’s iPad (iOS) signed in just now. Not you? Review it in Settings › Devices.', sound: 'default', data: { signIn: note.id } },
    ]);
  });
});

describe('a deployment from before codes', () => {
  it('no password provider is left: a password sign-in is refused', async () => {
    const t = await deployment(CLAIM);
    await signIn(t, CLAIM);
    await expect(t.action(api.auth.signIn, { provider: 'password', params: { flow: 'signIn', email: 'owner@example.com', password: 'correct horse battery' } })).rejects.toThrow();
  });

  it('its owner’s existing session keeps refreshing, and the dead password login is deleted once', async () => {
    const t = await deployment(CLAIM);
    const { as, refreshToken } = await signIn(t, CLAIM);
    await t.run(async (ctx) => {
      const owner = (await ctx.db.query('owner').first())!;
      await ctx.db.insert('authAccounts', { userId: owner.userId, provider: 'password', providerAccountId: 'owner@example.com', secret: 'scrypt-hash' });
    });
    const again = await t.action(api.auth.signIn, { refreshToken });
    expect(again.tokens?.token).toBeTruthy();
    expect(await t.mutation(internal.account.dropPasswordLogins, {})).toBe(1);
    expect(await t.mutation(internal.account.dropPasswordLogins, {})).toBe(0);
    expect(await t.run((ctx) => ctx.db.query('authAccounts').collect())).toEqual([]);
    await uses(as);
  });

  it('a deployment that still sets KEPLER_ACCESS_KEY ignores it: it claims nothing and opens nothing', async () => {
    const t = await deployment(CLAIM);
    vi.stubEnv('KEPLER_ACCESS_KEY', 'legacy-secret');
    await expect(signIn(t, 'legacy-secret')).rejects.toThrow(/claim code/);
    await refused(t, /Unexpected field `key`/, { key: 'legacy-secret' });
    await refused(t, SIGN_IN);
    const { as } = await signIn(t, CLAIM);
    await uses(as);
    await refused(as, /Unexpected field `key`/, { key: 'legacy-secret' });
  });

  it('no public function takes a key argument, so a call that sends the old access key fails validation', async () => {
    const missing: string[] = [];
    let n = 0;
    for (const [path, load] of Object.entries(modules)) {
      if (path.includes('.test.') || path.includes('/_generated/')) continue;
      const mod = (await load()) as Record<string, unknown>;
      for (const [name, fn] of Object.entries(mod)) {
        const f = fn as { isPublic?: boolean; isQuery?: boolean; isMutation?: boolean; isAction?: boolean; exportArgs?: () => string };
        if (!f?.isPublic || !(f.isQuery || f.isMutation || f.isAction) || !f.exportArgs) continue;
        n++;
        const args = JSON.parse(f.exportArgs()) as { type: string; value?: Record<string, unknown> };
        if (args.value && 'key' in args.value) missing.push(`${path.slice(2, -3)}:${name}`);
      }
    }
    expect(missing).toEqual([]);
    expect(n).toBeGreaterThan(100);
  });
});

describe('the owner’s name and email', () => {
  it('an owner made by in-app setup with a deploy key has no email until they give one, and the deployment never stands in', async () => {
    const t = await deployment();
    const code = 'a'.repeat(64);
    await mint(t, code, false);
    const { as } = await signIn(t, code, { device: 'Studio PC', platform: 'win32' });
    expect(await as.query(api.account.me, {})).toEqual({ email: null, name: '', title: '', photo: '' });
    await expect(t.mutation(api.account.setDetails, { name: 'Mara Quinn', email: 'mara@example.com' })).rejects.toThrow(SIGN_IN);
    expect(await as.mutation(api.account.setDetails, { name: '  Mara Quinn ', email: ' Mara@Example.com ' })).toBeNull();
    expect(await as.query(api.account.me, {})).toMatchObject({ email: 'mara@example.com', name: 'Mara Quinn' });
    const user = await t.run(async (ctx) => ctx.db.get((await ctx.db.query('owner').first())!.userId));
    expect([user?.name, user?.email]).toEqual(['Mara Quinn', 'mara@example.com']);
  });

  it('refuses anything that isn’t an email, and changes nothing when it does', async () => {
    const t = await deployment(CLAIM);
    const { as } = await signIn(t, CLAIM);
    for (const email of ['https://bright-otter-214.convex.cloud', 'bright-otter-214', 'mara', 'mara@', ''])
      await expect(as.mutation(api.account.setDetails, { name: 'Mara Quinn', email })).rejects.toThrow(/isn’t an email/);
    expect(await as.query(api.account.me, {})).toEqual({ email: null, name: '', title: '', photo: '' });
  });

  it('a field left out stays as it is: a name alone, an email alone, or nothing at all', async () => {
    const t = await deployment(CLAIM);
    const { as } = await signIn(t, CLAIM, { name: 'Mara' });
    await as.mutation(api.account.setDetails, {});
    expect(await as.query(api.account.me, {})).toMatchObject({ email: null, name: 'Mara' });
    await as.mutation(api.account.setDetails, { email: 'mara@example.com' });
    await as.mutation(api.account.setDetails, { name: 'Mara Quinn' });
    expect(await as.query(api.account.me, {})).toMatchObject({ email: 'mara@example.com', name: 'Mara Quinn' });
  });

  it('the claim code and pairing make owners without an email too, and a paired device reads the one given', async () => {
    const t = await deployment(CLAIM);
    const owner = await signIn(t, CLAIM, { name: 'Mara Quinn' });
    const { as } = owner;
    expect(await as.query(api.account.me, {})).toMatchObject({ email: null, name: 'Mara Quinn' });
    const { code } = await pair(owner);
    const phone = await signIn(t, code);
    expect(await phone.as.query(api.account.me, {})).toMatchObject({ email: null });
    await as.mutation(api.account.setDetails, { email: 'mara@example.com' });
    expect(await phone.as.query(api.account.me, {})).toMatchObject({ email: 'mara@example.com' });
  });

  it('reads a deployment kept where the email goes as no email', async () => {
    const t = await deployment(CLAIM);
    const { as } = await signIn(t, CLAIM);
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query('owner').first())!.userId, { email: 'https://bright-otter-214.convex.cloud' }));
    expect(await as.query(api.account.me, {})).toMatchObject({ email: null });
  });
});

describe('what Convex Auth leaves in authRateLimits', () => {
  const rows = (t: Deployment) => t.run(async (ctx) => (await ctx.db.query('authRateLimits').collect()).length);

  it('the keepSyncing cron clears up to 500 rows a run, however a caller made them', async () => {
    const t = await deployment(CLAIM);
    for (const email of ['sol@example.com', 'ana@example.com']) await t.action(api.auth.signIn, { params: { code: 'not-a-code', email } }).catch(() => null);
    expect(await rows(t)).toBe(2);
    await t.run(async (ctx) => {
      for (let i = 0; i < 600; i++) await ctx.db.insert('authRateLimits', { identifier: `caller-${i}@example.com`, lastAttemptTime: 0, attemptsLeft: 9 });
    });
    await t.mutation(internal.integrations.keepSyncing, {});
    expect(await rows(t)).toBe(102);
    await t.mutation(internal.integrations.keepSyncing, {});
    expect(await rows(t)).toBe(0);
    await signIn(t, CLAIM);
    expect(await t.run(async (ctx) => (await ctx.db.query('owner').collect()).length)).toBe(1);
  });
});
