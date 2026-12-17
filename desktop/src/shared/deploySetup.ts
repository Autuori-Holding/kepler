// Setting Kepler up on a Convex deployment from the first run, with a deploy key from the Convex dashboard
// (src/main/deploySetup.ts does the work). These are the parts the window and the main process share: which
// deployment a key is for, where the dashboard keeps its deploy keys, and how a key is kept out of every message.
import { deploymentUrlProblem } from './accounts';

/** What setup does, in order, as the window lists it. */
export const SETUP_STEPS = ['push', 'secrets', 'keys', 'claim', 'signIn'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** Why a pasted key can't set up this deployment, before anything is sent. */
export type KeyProblem = 'empty' | 'format' | 'notDeployment' | 'otherDeployment' | 'httpUrl';

/** How setup reaches the deployment: Convex Cloud through a deploy key, or a self-hosted backend through its admin key. */
export type SetupTarget = { kind: 'cloud'; url: string; name: string; key: string } | { kind: 'selfHosted'; url: string; key: string };

/** A Convex Cloud deployment's name from its URL (bright-otter-214 from https://bright-otter-214.convex.cloud, with or without a region), else null. */
export function cloudName(url: string): string | null {
  try {
    const { protocol, host } = new URL(url);
    if (protocol !== 'https:') return null;
    return /^([a-z0-9]+(?:-[a-z0-9]+)+)\.(?:[a-z0-9-]+\.)?convex\.cloud$/.exec(host)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The deployment's settings page in the Convex dashboard, where its deploy keys are, or the dashboard itself. */
export function dashboardUrl(url: string): string {
  const name = cloudName(url);
  return name ? `https://dashboard.convex.dev/d/${name}/settings` : 'https://dashboard.convex.dev';
}

/**
 * Which deployment a pasted key is for, checked against the URL before it's used. A Convex Cloud URL takes a deployment's
 * deploy key (dev:name|… or prod:name|…, as the dashboard makes them) for that same deployment. Any other URL is a
 * self-hosted backend and takes its admin key (name|…), sent only over https or to a backend on this computer.
 */
export function setupTarget(url: string, pasted: string): SetupTarget | { problem: KeyProblem; keyFor?: string } {
  const key = pasted.trim();
  if (!key) return { problem: 'empty' };
  const m = /^(?:([a-z]+):)?([^|\s]+)\|(\S+)$/.exec(key);
  if (!m) return { problem: 'format' };
  const [, type, owner] = m;
  const name = cloudName(url);
  if (type && type !== 'dev' && type !== 'prod') return { problem: 'notDeployment' };
  if (!name) return type ? { problem: 'otherDeployment', keyFor: owner } : deploymentUrlProblem(url) ? { problem: 'httpUrl' } : { kind: 'selfHosted', url, key };
  if (owner !== name) return { problem: 'otherDeployment', keyFor: owner };
  return { kind: 'cloud', url, name, key };
}

/** Text with the key, and anything shaped like a deploy or admin key, taken out: for errors shown or logged anywhere. */
export function redact(text: string, key: string): string {
  let out = text;
  const secret = key.trim();
  for (const part of [secret, secret.split('|').slice(1).join('|')]) if (part.length >= 8) out = out.split(part).join('[key]');
  return out.replace(/\b(?:[a-z]+:)*[\w.-]+\|[A-Za-z0-9+/=_-]{16,}/g, '[key]');
}
