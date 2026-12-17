// This Mac's sign-in to its Kepler account (Convex Auth, convex/auth.ts).
//
// The main process holds the refresh token and hands every window only the short-lived access token (auth:token), so
// no page ever sees the refresh token. A claim sign-in waiting for the owner's yes keeps its code and request secret here
// too; a window only hears the check number and when it times out. A computer that seals secrets (config.ts sealing: the login Keychain on a
// Developer ID Mac build, DPAPI on Windows, a keyring on Linux) keeps it in userData/session.json sealed with
// safeStorage; others keep it in userData/session, readable only by your user account. A plain file found on a computer
// that seals is sealed on launch.
//
// The session is the only way in: a sign-in the Keychain won't give back, or an ended session, brings the Mac to its
// sign-in screen.
import { ConvexHttpClient } from 'convex/browser';
import { app, safeStorage } from 'electron';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { api } from '../../convex/_generated/api';
import { deploymentName, deploymentUrl, deploymentUrlProblem } from '../shared/accounts';
import { startPairing, type PairingCode } from '../shared/pairing';
import type { ServerCheck, SignInResult, SignInWait } from '../shared/bridge';
import { claimWait, requestOutcome, untilAnswered, type ClaimWait } from '../shared/claim';
import { t } from '../shared/i18n';
import { NAME_MAX, PROFILE_PREFS } from '../shared/profile';
import { saveSettings, seal, sealKept, sealing, settings, unseal } from './config';

interface Saved {
  /** The deployment the session belongs to; another Convex URL means signed out. */
  url: string;
  /** The account's email, from before sign-in codes; '' for an account signed in with a code. */
  email: string;
  /** Base64 safeStorage ciphertext of the refresh token, when this computer seals secrets. */
  enc?: string;
}

let saved: Saved | null = null;
let refresh = '';
let unreadable = false;
let token = '';
let tokenExp = 0;
let inflight: Promise<string | null> | null = null;
let changed: () => void = () => undefined;

const file = () => join(app.getPath('userData'), 'session.json');
const plainFile = () => join(app.getPath('userData'), 'session');

/** Runs when this Mac signs in or out, including a sign-out the deployment decided (an ended or expired session). */
export const onSessionChange = (cb: () => void): void => {
  changed = cb;
};

export function loadSession(): void {
  saved = null;
  refresh = '';
  unreadable = false;
  token = '';
  tokenExp = 0;
  try {
    saved = JSON.parse(readFileSync(file(), 'utf8')) as Saved;
  } catch {
    return;
  }
  if (!saved || saved.url !== settings().convexUrl) {
    saved = null;
    return;
  }
  let plain = '';
  try {
    plain = readFileSync(plainFile(), 'utf8').trim();
  } catch {}
  const sealed = saved.enc && safeStorage.isEncryptionAvailable() ? unseal(saved.enc) : '';
  refresh = sealed || plain;
  unreadable = !refresh;
  if (plain && !sealed && sealing()) keep(saved, plain);
  else if (plain && sealed && sealKept()) rmSync(plainFile(), { force: true });
}

/**
 * What this device is signed in as (its email, else its deployment's name), or null. A session the Keychain wouldn't
 * give back counts as signed out until it does.
 */
export const account = (): string | null => (refresh && saved ? saved.email || deploymentName(saved.url) : null);

/** This Mac's sign-in as it stands, for parking it while another account is active (accounts.ts). */
export const currentSession = (): { email: string; refresh: string } | null => (refresh && saved ? { email: saved.email, refresh } : null);

/** Makes a parked sign-in this Mac's again without announcing it, since switching accounts reconnects by itself. */
export function adoptSession(url: string, email: string, refreshToken: string): void {
  token = '';
  tokenExp = 0;
  keep({ url, email }, refreshToken);
}

/** A saved sign-in this launch couldn't read (the Keychain refused). It stays saved, so a later launch can. */
export const sessionUnreadable = (): boolean => unreadable;

function keep(next: Saved, nextRefresh: string): void {
  refresh = nextRefresh;
  unreadable = false;
  const enc = sealing() ? seal(nextRefresh) : undefined;
  saved = { url: next.url, email: next.email, ...(enc ? { enc } : {}) };
  mkdirSync(dirname(file()), { recursive: true });
  if (enc && sealKept()) rmSync(plainFile(), { force: true });
  else {
    writeFileSync(plainFile(), nextRefresh, { mode: 0o600 });
    chmodSync(plainFile(), 0o600);
  }
  writeFileSync(file(), JSON.stringify(saved, null, 2));
}

/** Forgets this Mac's session locally; `announce` false when the caller reconnects and broadcasts itself. */
export function forgetSession(announce = true): void {
  const had = !!saved;
  saved = null;
  refresh = '';
  unreadable = false;
  token = '';
  tokenExp = 0;
  rmSync(file(), { force: true });
  rmSync(plainFile(), { force: true });
  if (had && announce) changed();
}

function useToken(jwt: string): string {
  token = jwt;
  try {
    tokenExp = (JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()) as { exp: number }).exp * 1000;
  } catch {
    tokenExp = 0;
  }
  return jwt;
}

async function refreshNow(): Promise<string | null> {
  const used = refresh, at = saved;
  if (!used || !at) return null;
  try {
    const r = await new ConvexHttpClient(at.url).action(api.auth.signIn, { refreshToken: used });
    if (refresh !== used) return token || null;
    if (!r.tokens) {
      forgetSession();
      return null;
    }
    keep(at, r.tokens.refreshToken);
    return useToken(r.tokens.token);
  } catch {
    // Offline, or a deployment without Convex Auth yet: keep the session and try again on the next call.
    return token && tokenExp > Date.now() ? token : null;
  }
}

/**
 * A short-lived access token for this Mac's session, or null when it isn't signed in.
 * One refresh at a time, shared by every window and the main process's own connection.
 */
export function authToken(force = false): Promise<string | null> {
  if (!refresh) return Promise.resolve(null);
  if (!force && token && tokenExp - Date.now() > 60_000) return Promise.resolve(token);
  return (inflight ??= refreshNow().finally(() => {
    inflight = null;
  }));
}

/**
 * This computer's name as Settings › Devices lists it, and as setup shows a claim sign-in to the owner: the Mac's
 * Computer Name, else the host name (the PC's name on Windows). It goes only to the deployment being signed in to.
 */
function deviceName(): string {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim();
      if (name) return name;
    } catch {}
  }
  return hostname().replace(/\.local$/, '');
}

/** Why a sign-in failed, in words for the form. */
export function signInError(e: unknown): string {
  const data = (e as { data?: unknown }).data;
  if (typeof data === 'string') return data;
  const text = e instanceof Error ? e.message : String(e);
  if (/InvalidSecret|InvalidAccountId|Invalid credentials/.test(text)) return t('shell.signIn.codeFailed');
  if (/Provider `?code`? is not configured/.test(text)) return t('shell.signIn.olderServer');
  if (/Could not find public function/.test(text)) return t('shell.signIn.noAccounts');
  return t('shell.signIn.unreachable');
}

/** A Convex error for a function the deployment doesn't have. */
const missing = (e: unknown): boolean => /Could not find public function/.test(e instanceof Error ? e.message : String(e));

/**
 * The first-run server step. Asks the deployment for account:status, which needs no sign-in; a deployment without it
 * is told apart by data:snapshot, which every Kepler has had: there, an older Kepler; missing too, a Convex deployment
 * without Kepler. Anything else never answered as Convex, so it's unreachable from here.
 */
export async function checkServer(input: string): Promise<ServerCheck> {
  const url = deploymentUrl(input);
  const problem = deploymentUrlProblem(url);
  if (problem) return { ok: false, error: t(problem === 'http' ? 'shell.signIn.httpsOnly' : 'shell.signIn.fullUrl') };
  const host = new URL(url).host;
  if (host.endsWith('.convex.site')) return { ok: false, error: t('shell.signIn.httpActions') };
  try {
    const client = new ConvexHttpClient(url);
    try {
      const { hasOwner, claimNeedsCode } = await client.query(api.account.status, {});
      return { ok: true, url, hasOwner, claimNeedsCode: claimNeedsCode === true };
    } catch (e) {
      if (!missing(e)) throw e;
      const older = await client.query(api.data.snapshot, {}).then(
        () => true,
        (e2: unknown) => !missing(e2),
      );
      return older ? { ok: false, error: t('shell.signIn.olderServer') } : { ok: false, error: t('shell.signIn.noKepler'), noKepler: true };
    }
  } catch {
    return { ok: false, error: t('shell.signIn.unreachableHost', { host }) };
  }
}

/** A sign-in that worked on the deployment but isn't this Mac's yet (`commitSignIn` makes it so). */
export interface Obtained {
  url: string;
  name: string;
  signedUp: boolean;
  refreshToken: string;
  token: string;
}

/** What signing in takes: a code (the claim code or a pairing code), the deployment, and a name for a new owner. */
export type SignInInput = { code: string; url?: string; name?: string };

/** A code sign-in on its way: the deployment, the code, and the new owner's name when it creates the account. */
type Attempt = { url: string; code: string; name: string; signedUp: boolean };

/**
 * The claim sign-in waiting for the owner's yes, kept here with its request secret and code so no window holds them.
 * One at a time: a new sign-in takes the last one's request back.
 */
let waiting: (Attempt & { wait: ClaimWait; stop: AbortController }) | null = null;

/**
 * The deployment's sign-in with a code, which also hears this device's name and platform for setup and every signed-in
 * device's notice. A claim code that needs the owner's yes answers with a wait instead, kept in `waiting`.
 */
async function redeem(a: Attempt, request?: string): Promise<Obtained | string | { wait: SignInWait }> {
  const device = deviceName();
  try {
    const r = await new ConvexHttpClient(a.url).action(api.auth.signIn, {
      provider: 'code',
      params: { code: a.code, device, platform: process.platform, ...(a.signedUp && a.name ? { name: a.name } : {}), ...(request ? { request } : {}) },
    });
    if (!r.tokens) return t('shell.signIn.unfinished');
    return { url: a.url, name: a.name, signedUp: a.signedUp, refreshToken: r.tokens.refreshToken, token: r.tokens.token };
  } catch (e) {
    const wait = claimWait(e);
    if (!wait) return signInError(e);
    if (request) return t('shell.signIn.unfinished');
    await cancelSignIn();
    waiting = { ...a, wait, stop: new AbortController() };
    return { wait: { check: wait.check, until: wait.until, device } };
  }
}

/**
 * Signs in to a deployment's owner account with a code, creating the account when the deployment has no owner yet,
 * without touching this Mac's own sign-in. The deployment decides what the code is (convex/pairing.ts). A new owner's
 * name, when given, becomes the profile name. Answers why it couldn't, or a wait for the owner's yes in the setup
 * terminal (`obtainApproved` hears the answer).
 */
export async function obtainSignIn(input: SignInInput): Promise<Obtained | string | { wait: SignInWait }> {
  const url = input.url?.trim() ? deploymentUrl(input.url) : settings().convexUrl;
  if (!url) return t('shell.signIn.urlFirst');
  if (deploymentUrlProblem(url) === 'http') return t('shell.signIn.httpsOnly');
  const name = input.name?.trim().slice(0, NAME_MAX) ?? '';
  try {
    const { hasOwner } = await new ConvexHttpClient(url).query(api.account.status, {});
    return await redeem({ url, code: input.code.trim(), name, signedUp: !hasOwner });
  } catch (e) {
    return signInError(e);
  }
}

/**
 * Waits for the owner's answer to the claim sign-in `obtainSignIn` left waiting, asking claim:request every 2 s until
 * it times out (CONFIRM_TTL, 3 minutes), then signs in with the code and the request once they said yes. Answers the
 * sign-in, why not, or '' once `cancelSignIn` stopped it.
 */
export async function obtainApproved(): Promise<Obtained | string> {
  const w = waiting;
  if (!w) return t('shell.signIn.notWaiting');
  const client = new ConvexHttpClient(w.url);
  const state = await untilAnswered(() => client.query(api.claim.request, { request: w.wait.request }), w.wait, { signal: w.stop.signal });
  if (w.stop.signal.aborted) return '';
  if (waiting === w) waiting = null;
  const why = requestOutcome(state);
  if (why) return why;
  const got = await redeem(w, w.wait.request);
  return typeof got === 'object' && 'wait' in got ? t('shell.signIn.unfinished') : got;
}

/** Stops waiting for the owner's answer and takes the request back on the deployment, so setup stops asking. */
export async function cancelSignIn(): Promise<void> {
  const w = waiting;
  if (!w) return;
  waiting = null;
  w.stop.abort();
  await new ConvexHttpClient(w.url).mutation(api.claim.withdraw, { request: w.wait.request }).catch(() => undefined);
}

/**
 * Makes a sign-in this Mac's: saves the URL (only now, so a wrong code never moves Setup off its form), keeps the
 * session, names the device and, for a new account, the profile. `announce` false when the caller reconnects itself.
 */
export async function commitSignIn(got: Obtained, announce = true): Promise<void> {
  if (got.url !== settings().convexUrl) saveSettings({ convexUrl: got.url });
  keep({ url: got.url, email: '' }, got.refreshToken);
  const authed = new ConvexHttpClient(got.url);
  authed.setAuth(useToken(got.token));
  await authed.mutation(api.account.nameDevice, { name: deviceName() }).catch(() => undefined);
  if (got.signedUp && got.name) await authed.mutation(api.prefs.set, { name: PROFILE_PREFS.name, value: got.name }).catch(() => undefined);
  if (announce) changed();
}

/** Signs this Mac in (`obtainSignIn`, then `commitSignIn`). Answers null, why it couldn't, or a wait for the owner's yes. */
export async function signIn(input: SignInInput): Promise<SignInResult> {
  const got = await obtainSignIn(input);
  if (typeof got === 'string' || 'wait' in got) return got;
  await commitSignIn(got);
  return null;
}

/** Finishes the sign-in `signIn` left waiting once the owner says yes. Answers null, why not, or '' after Cancel. */
export async function finishSignIn(): Promise<string | null> {
  const got = await obtainApproved();
  if (typeof got === 'string') return got;
  await commitSignIn(got);
  return null;
}

/** Ends a session on its deployment from its refresh token: an account signed out while another one is active. */
export async function endSession(url: string, refreshToken: string): Promise<void> {
  try {
    const r = await new ConvexHttpClient(url).action(api.auth.signIn, { refreshToken });
    if (!r.tokens) return;
    const client = new ConvexHttpClient(url);
    client.setAuth(r.tokens.token);
    await client.action(api.auth.signOut, {});
  } catch {
    return;
  }
}

/**
 * A pairing code for a new device on this Mac's account, or why not. Only the main process can start pairing: the
 * deployment asks for this session's refresh token as proof (convex/pairing.ts start), and no window ever holds it.
 */
export async function pairingCode(): Promise<PairingCode | string> {
  const jwt = await authToken();
  const at = saved, proof = refresh;
  if (!jwt || !at || !proof) return t('shell.setup.signInAgain');
  const client = new ConvexHttpClient(at.url);
  client.setAuth(jwt);
  try {
    const { code, expiresAt } = await startPairing((args) => client.mutation(api.pairing.start, args), proof);
    return { code, expiresAt };
  } catch (e) {
    const data = (e as { data?: unknown }).data;
    return typeof data === 'string' ? data : t('shell.signIn.unreachable');
  }
}

/** Ends this Mac's session on the deployment, then forgets it here even when the deployment can't be reached. */
export async function signOut(): Promise<void> {
  const url = saved?.url, jwt = await authToken();
  if (url && jwt) {
    const client = new ConvexHttpClient(url);
    client.setAuth(jwt);
    await client.action(api.auth.signOut, {}).catch(() => undefined);
  }
  forgetSession();
}
