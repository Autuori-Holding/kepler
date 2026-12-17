// Kepler Agent's Slack messages: which channel or person "to" names, and the "Sent using kepler" line Slack shows under
// it. Convex sends only when you press Send on the card the Mac and phone apps show.
import { taggedChannelId } from './channelTags';

/** Where an Agent message can go: a channel you're in, or a person (into your DM with them). */
export interface SlackTarget { kind: 'channel' | 'person'; id: string; name: string; real?: string; private?: boolean }

/** The grey line under every message Kepler Agent sends, the way Slack's MCP signs "Sent using @Claude". */
export const SIGNATURE = 'Sent using *kepler*';
/** One section block holds this much, so an Agent message is at most this long. */
export const SEND_MAX = 3000;

/** The message as Slack draws it: the text, then the signature in a context block (Slack's small grey label font). */
export const signedBlocks = (text: string) => [
  { type: 'section', text: { type: 'mrkdwn', text } },
  { type: 'context', elements: [{ type: 'mrkdwn', text: SIGNATURE }] },
];

/** "#launch" for a channel, the name for a person. */
export const targetLabel = (t: Pick<SlackTarget, 'kind' | 'name'>): string => (t.kind === 'channel' ? `#${t.name}` : t.name);

const words = (s: string) => s.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The one channel or person `to` names. A channel tagged in a composer (<#C123|name>, channelTags.ts) is that exact
 * channel, by id. Otherwise a leading # means a channel and @ a person. A name matches whole and without
 * case: a channel's name, or a person's Slack name or full name. A person's first name counts only when no whole name
 * matched. More than one match, or none, is an error that names the candidates so the agent can ask which.
 */
export function resolveTarget(list: readonly SlackTarget[], to: string): { ok: true; target: SlackTarget } | { ok: false; error: string } {
  const tagged = taggedChannelId(to);
  if (tagged && to.trim().startsWith('<')) {
    const hit = list.find((t) => t.kind === 'channel' && t.id === tagged);
    return hit ? { ok: true, target: hit } : { ok: false, error: `The tagged channel ${to.trim()} isn't one you're in, so Kepler can't send there` };
  }
  const raw = to.trim(), q = raw.replace(/^[#@]/, '').trim().toLowerCase();
  const kind = raw.startsWith('#') ? 'channel' : raw.startsWith('@') ? 'person' : null;
  if (!q) return { ok: false, error: 'to names a #channel or a person' };
  const pool = list.filter((t) => !kind || t.kind === kind);
  const byId = pool.find((t) => t.id.toLowerCase() === q);
  if (byId) return { ok: true, target: byId };
  let hits = pool.filter((t) => t.name.toLowerCase() === q || t.real?.toLowerCase() === q);
  if (!hits.length) hits = pool.filter((t) => t.kind === 'person' && [t.name, t.real ?? ''].some((n) => words(n)[0] === q));
  if (hits.length === 1) return { ok: true, target: hits[0]! };
  const named = (ts: readonly SlackTarget[]) => ts.slice(0, 5).map((t) => (t.real && t.real !== t.name ? `${t.real} (${t.name})` : targetLabel(t))).join(', ');
  if (hits.length) return { ok: false, error: `“${raw}” matches ${hits.length} in Slack: ${named(hits)}. Ask which one` };
  const near = pool.filter((t) => t.name.toLowerCase().includes(q) || t.real?.toLowerCase().includes(q));
  return { ok: false, error: `No ${kind === 'channel' ? 'channel' : kind === 'person' ? 'person' : 'channel or person'} called “${raw}” that you can send to in Slack${near.length ? `. Close: ${named(near)}` : ''}` };
}
