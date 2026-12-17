// Slack channels tagged in a composer: typing # opens a picker of the channels you're in, and the one you pick sits in
// the text as a chip, "#name", that Backspace deletes whole. A sent message carries each chip as Slack's own channel
// reference, <#C123|name>, so whoever reads it (Kepler Agent, a Captain, Slack itself) gets the exact channel id and not a
// name to guess from. The Mac and phone composers share this; convex/inbox.ts slackChannels lists the channels.

/** A channel the picker offers: its Slack id, its name without the #, and whether it's private (drawn with a lock). */
export interface Channel { id: string; name: string; private?: boolean }
/** What slackChannels returns. `noPrivate`: the Slack connection lacks groups:read, so private channels aren't listed. */
export interface ChannelList { channels: Channel[]; noPrivate?: boolean }

const NAME_CHAR = /[\p{L}\p{N}_-]/u;
/** A # being typed: at the start or after a space or "(", then up to 80 name characters, ending at the caret. */
const QUERY = /(^|[\s(])#([\p{L}\p{N}_-]{0,80})$/u;
/** Slack's channel reference: <#C123|name>, or <#C123> with no name. */
const TAG = /<#([CG][A-Z0-9]+)(?:\|([^>\n]*))?>/g;

/** The # being typed before the caret: where it starts and what follows it, or null. */
export function channelQuery(text: string, caret: number): { start: number; q: string } | null {
  const m = QUERY.exec(text.slice(0, caret));
  return m ? { start: caret - m[2]!.length - 1, q: m[2]! } : null;
}

/** Channels matching what follows the #, best first: names that start with it, then a part after - or _ that does, then any that contain it. */
export function findChannels(list: readonly Channel[], query: string, max = 50): Channel[] {
  const q = query.trim().toLowerCase();
  if (!q) return list.slice(0, max);
  const tier = (name: string) => {
    const n = name.toLowerCase();
    return n.startsWith(q) ? 0 : n.split(/[-_]+/).some((w) => w.startsWith(q)) ? 1 : n.includes(q) ? 2 : 3;
  };
  return list.map((c) => ({ c, t: tier(c.name) })).filter((x) => x.t < 3).sort((a, b) => a.t - b.t).map((x) => x.c).slice(0, max);
}

/** Where each picked channel's chip sits in the text: a "#name" with a space, "(" or the start before it and no name character after it. */
export function channelChips(text: string, picked: readonly Channel[]): { start: number; end: number; channel: Channel }[] {
  if (!picked.length) return [];
  const byName = new Map(picked.map((c) => [c.name.toLowerCase(), c]));
  const longest = [...byName.keys()].sort((a, b) => b.length - a.length);
  const out: { start: number; end: number; channel: Channel }[] = [];
  for (let i = text.indexOf('#'); i !== -1; i = text.indexOf('#', i + 1)) {
    if (i > 0 && !/[\s(]/.test(text[i - 1]!)) continue;
    const rest = text.slice(i + 1).toLowerCase();
    const name = longest.find((n) => rest.startsWith(n) && !NAME_CHAR.test(rest[n.length] ?? ''));
    if (!name) continue;
    out.push({ start: i, end: i + 1 + name.length, channel: byName.get(name)! });
    i += name.length;
  }
  return out;
}

/** The text cut into plain runs and chips, for the layer drawn under a composer's text. */
export function channelRuns(text: string, picked: readonly Channel[]): { text: string; channel?: Channel }[] {
  const out: { text: string; channel?: Channel }[] = [];
  let at = 0;
  for (const chip of channelChips(text, picked)) {
    if (chip.start > at) out.push({ text: text.slice(at, chip.start) });
    out.push({ text: text.slice(chip.start, chip.end), channel: chip.channel });
    at = chip.end;
  }
  if (at < text.length || !out.length) out.push({ text: text.slice(at) });
  return out;
}

/** The chip Backspace at `caret` deletes whole: one that ends at the caret or has the caret inside it. */
export function chipAt(text: string, caret: number, picked: readonly Channel[]): { start: number; end: number } | null {
  const chip = channelChips(text, picked).find((c) => c.start < caret && caret <= c.end);
  return chip ? { start: chip.start, end: chip.end } : null;
}

/**
 * A field that reports only its new text (the phone's): when `next` is `prev` with one character deleted inside or at
 * the end of a chip, the text with that whole chip gone and the caret where it was. Null for any other change.
 */
export function chipDeleted(prev: string, next: string, picked: readonly Channel[]): { text: string; caret: number } | null {
  if (next.length !== prev.length - 1) return null;
  let i = 0;
  while (i < next.length && next[i] === prev[i]) i++;
  if (prev.slice(i + 1) !== next.slice(i)) return null;
  const chip = channelChips(prev, picked).find((c) => c.start <= i && i < c.end);
  return chip ? { text: prev.slice(0, chip.start) + prev.slice(chip.end), caret: chip.start } : null;
}

/** The text to send: each chip as <#id|name>, so the exact channel goes with it. */
export function withChannelIds(text: string, picked: readonly Channel[]): string {
  let out = '', at = 0;
  for (const chip of channelChips(text, picked)) {
    out += text.slice(at, chip.start) + `<#${chip.channel.id}|${chip.channel.name}>`;
    at = chip.end;
  }
  return out + text.slice(at);
}

/** A sent text back in a composer (Edit, a send that didn't go): each <#id|name> back as a chip. */
export function fromChannelIds(text: string): { text: string; picked: Channel[] } {
  const picked: Channel[] = [];
  const plain = text.replace(TAG, (whole, id: string, name?: string) => {
    if (!name) return whole;
    if (!picked.some((c) => c.id === id)) picked.push({ id, name });
    return `#${name}`;
  });
  return { text: plain, picked };
}

/** A sent text cut into plain runs and tagged channels, for a chat bubble: <#id|name> is drawn as #name. */
export function taggedRuns(text: string): { text: string; channel?: Channel }[] {
  const out: { text: string; channel?: Channel }[] = [];
  let at = 0;
  for (const m of text.matchAll(TAG)) {
    if (!m[2]) continue;
    if (m.index! > at) out.push({ text: text.slice(at, m.index) });
    out.push({ text: `#${m[2]}`, channel: { id: m[1]!, name: m[2] } });
    at = m.index! + m[0].length;
  }
  if (at < text.length || !out.length) out.push({ text: text.slice(at) });
  return out;
}

/** The channel id a Slack reference names: <#C123|name>, <#C123> or #C123. Null for anything else, such as "#launch". */
export function taggedChannelId(to: string): string | null {
  const t = to.trim();
  const m = /^<#([CG][A-Z0-9]+)(?:\|[^>\n]*)?>$/.exec(t) ?? /^#([CG][A-Z0-9]+)$/.exec(t);
  return m ? m[1]! : null;
}
