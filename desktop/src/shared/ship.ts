// Ship requests: a Captain asks you to approve or deny shipping a pull request by putting one marker per PR in its
// needs-you message, an HTML comment Capy's markdown doesn't draw:
//
//   <!-- kepler:ship {"repo":"lumen/site","number":244,"title":"Speaker and seek bar","sha":"abc1234","summary":"One sentence."} -->
//
// The pull request can also be named by `pr` (a number, "#244" or "lumen/site#244") or by `url` (its GitHub
// link), in which case `repo` may be left out.
//
// Kepler draws a card for each one, and its buttons answer in the Captain's chat with a fixed line ("ship it on
// lumen/site#244" or "no on lumen/site#244") that the Captain acts on. The format is written up in
// the PR that added it and in the Captain drive's handoffs/ship-card-format.md.

/** One ship request: the pull request, its head commit when the Captain gave it, and a one-sentence summary. */
export interface ShipAsk { repo: string; number: number; title: string; summary: string; sha?: string }
/**
 * A ship request where it was asked: still waiting on you, what you answered (`said`: your message that named it, when
 * you answered in your own words), closed by the agent with a kepler:close marker (`by`, the Captain's name), or replaced by
 * the same request in a later message (`head`, the newer copy's sha when it moved). `closedAt` is when the message that
 * closed or replaced it came.
 */
export interface ShipRow extends ShipAsk { state: 'open' | 'approved' | 'denied' | 'answered' | 'closed' | 'replaced'; said?: string; by?: string; head?: string; closedAt?: number; pull?: PullLanding }

/**
 * Where a ship request's pull request stands on GitHub, once that settles it (capy:view reads it, convex/pulls.ts):
 * `merged` by GitHub, `landed` when its squash commit is on the base branch while GitHub still shows it open or closed
 * (a merge through the API can land the commit and fail before it marks the pull request merged), or `closed` without
 * either. `commit` is the merge or squash commit's short sha, `at` when it landed or closed.
 */
export interface PullLanding { state: 'merged' | 'landed' | 'closed'; base: string; commit?: string; at?: number }

/** Whether a ship request's pull request is on its base branch, merged or squashed there. */
export const pullLanded = (s: Pick<ShipRow, 'pull'>): boolean => s.pull?.state === 'merged' || s.pull?.state === 'landed';

/** `owner/name#number` in lower case: how a pull request's GitHub state is stored and looked up. */
export const pullKey = (a: Pick<ShipAsk, 'repo' | 'number'>): string => `${a.repo.toLowerCase()}#${a.number}`;

const MARKER = /<!--\s*kepler:ship\b([\s\S]*?)-->/g;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const GITHUB = /^(?:https?:\/\/)?(?:www\.)?github\.com\//i;

/** A pull request as a marker names it: a number, "#244", "owner/name#244", or its GitHub link. */
function pullRef(x: unknown): { repo?: string; number: number } | null {
  if (typeof x === 'number') return Number.isInteger(x) && x > 0 ? { number: x } : null;
  if (typeof x !== 'string') return null;
  const s = x.trim(), m = (GITHUB.test(s) ? /^([\w.-]+\/[\w.-]+)\/pulls?\/(\d+)(?:[/?#].*)?$/.exec(s.replace(GITHUB, '')) : null) ?? /^(?:([\w.-]+\/[\w.-]+)#|#)?(\d+)$/.exec(s);
  return m && Number(m[2]) > 0 ? { ...(m[1] ? { repo: m[1] } : {}), number: Number(m[2]) } : null;
}

/** One marker's body as a ship request, or why it can't be one. */
function readShip(body: string): ShipAsk | string {
  let v: unknown;
  try {
    v = JSON.parse(body.trim());
  } catch {
    return 'not JSON';
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'not a JSON object';
  const o = v as Record<string, unknown>;
  const refs = (['number', 'pr', 'url'] as const).flatMap((k) => (o[k] === undefined ? [] : [pullRef(o[k])]));
  if (!refs.length) return 'no "number", "pr" or "url"';
  const ref = refs.find(Boolean);
  if (!ref) return 'no PR number in "number", "pr" or "url"';
  const given = typeof o.repo === 'string' ? o.repo.trim().replace(GITHUB, '').replace(/(?:\.git)?\/*$/, '') : '';
  const repo = ref.repo ?? given, number = ref.number;
  if (!REPO.test(repo)) return given ? `"repo" isn't owner/name` : 'no "repo"';
  const same = (r: string) => r.toLowerCase() === repo.toLowerCase();
  if (refs.some((r) => r && (r.number !== number || (r.repo && !same(r.repo)))) || (given && REPO.test(given) && !same(given))) return 'its fields name different pull requests';
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).replace(/\s+/g, ' ').trim() : '');
  const sha = str('sha');
  return { repo, number, title: str('title') || `${repo}#${number}`, summary: str('summary'), ...(/^[0-9a-f]{7,40}$/i.test(sha) ? { sha: sha.slice(0, 7) } : {}) };
}

/** Every ship marker in a message, read: the ship requests in order (a repeated pull request only once), and why each broken marker was skipped. */
export function shipMarkers(text: string): { asks: ShipAsk[]; broken: string[] } {
  const asks: ShipAsk[] = [], broken: string[] = [];
  for (const [whole, body] of text.matchAll(MARKER)) {
    const a = readShip(body!);
    if (typeof a === 'string') broken.push(`${whole.replace(/\s+/g, ' ').slice(0, 200)}: ${a}`);
    else if (!asks.some((x) => x.repo.toLowerCase() === a.repo.toLowerCase() && x.number === a.number)) asks.push(a);
  }
  return { asks, broken };
}

/** The ship requests in a message, in order, one per pull request; a broken marker is skipped (`shipMarkers` says why). */
export const shipAsks = (text: string): ShipAsk[] => shipMarkers(text).asks;

/** A message without its ship markers, which only Kepler reads. */
export const stripShip = (text: string): string => text.replace(MARKER, '');

/** `repo#number`, as the card shows and the answer names it. */
export const shipRef = (a: Pick<ShipAsk, 'repo' | 'number'>): string => `${a.repo}#${a.number}`;

/** What Approve and Deny send as your reply in the Captain's chat. */
export const shipReply = (a: Pick<ShipAsk, 'repo' | 'number'>, approve: boolean): string => `${approve ? 'ship it' : 'no'} on ${shipRef(a)}`;

/**
 * A message that ships every open request at once, the way you often answer a batch: it starts with "Ship it all",
 * "ship all", "approve all" or "ship everything" (after an optional "yes", "ok" or "I"), or ends with "and ship all".
 */
const SHIP_ALL = /^\s*(?:(?:yes|ok|okay|yep)[,.!]?\s+)?(?:i\s+)?(?:ship|approve)\s+(?:(?:it|them)\s+)?(?:all|everything)\b|\band\s+(?:ship|approve)\s+(?:(?:it|them)\s+)?all\W*$/i;

/**
 * The other way you approve a batch in your own words: approve, ship or merge followed by them, these, those, both, all
 * or everything, in a message that also says it's about cards or pull requests ("All of the cards you sent, I approve
 * of them"). Without that, "approve all of these changes" could be about anything. A question, or a not, don't, hold
 * or wait anywhere in it, approves nothing.
 */
const BATCH = /\b(?:ship|approve|merge)\s+(?:of\s+)?(?:them|these|those|both|all|everything)\b/i;
const BATCH_ABOUT = /\b(?:cards?|prs?|pull requests?)\b/i;
const NOT = /\b(?:not|never|don['’]?t|do not|hold|wait)\b|\?/i;

/** Whether a message approves every ship request still open above it: a ship-them-all message, or a batch approval of the cards (BATCH). */
export const shipsAll = (text: string): boolean => SHIP_ALL.test(text) || (BATCH.test(text) && BATCH_ABOUT.test(text) && !NOT.test(text));

/** What one of your messages answered about a ship request: approved (its own Approve line, or a ship-them-all message), denied, or nothing about it. */
export function shipDecision(text: string, a: Pick<ShipAsk, 'repo' | 'number'>): 'approved' | 'denied' | null {
  const ref = shipRef(a).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*(ship it|no) on ${ref}(?!\\d)`, 'i').exec(text);
  return m ? (m[1]!.toLowerCase() === 'no' ? 'denied' : 'approved') : shipsAll(text) ? 'approved' : null;
}

/** An approval typed in full words, once the pull requests it names are taken out: "ship it", "approve", "ok merge it", "lgtm, ship". */
const APPROVAL = /^(?:(?:yes|yep|yeah|ok|okay|sure|great|perfect|nice|cool|lgtm|looks good)\s+)*(?:(?:go ahead and\s+)?(?:ship|merge)(?:\s+(?:it|this|that))?|approved?(?:\s+(?:it|this|that))?|lgtm)(?:\s+(?:please|thanks|thank you))?$/;

/**
 * A message that is only an approval, typed: "ship it", "approve", "lgtm, ship it", or one that names its pull
 * requests too ("ship 604", "ship it on #604", "approve lumen/site#623 and #624"). `refs` are the pull
 * requests it names (a bare number of 2 or more digits counts as one), empty when it names none. Null for any other
 * message, so "ship it after the copy fix" or "approve, but rename it first" approves nothing.
 */
export function typedApproval(text: string): { refs: { repo?: string; number: number }[] } | null {
  const refs: { repo?: string; number: number }[] = [];
  const rest = text
    .toLowerCase()
    .replace(/(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pulls?\/(\d+)\S*/g, (_, repo: string, n: string) => (refs.push({ repo, number: Number(n) }), ' '))
    .replace(/(?:\b([\w.-]+\/[\w.-]+))?#(\d+)\b/g, (_, repo: string | undefined, n: string) => (refs.push({ ...(repo ? { repo } : {}), number: Number(n) }), ' '))
    .replace(/\b(\d{2,})\b/g, (_, n: string) => (refs.push({ number: Number(n) }), ' '))
    .replace(/\b(?:on|and|both|prs?|pull requests?)\b/g, refs.length ? ' ' : '$&')
    .replace(/[^a-z\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return APPROVAL.test(rest) ? { refs } : null;
}

/**
 * The ship requests in a Captain message as the chat shows them, given your messages after it (oldest first). One you
 * answered shows what you said; every other one stays open until its own `ship it on` or `no on` arrives (or a
 * ship-them-all message, see shipDecision), whatever else you write meanwhile.
 */
export function shipRows(text: string, yours: readonly string[]): ShipRow[] {
  return shipAsks(text).map((a): ShipRow => ({ ...a, state: yours.map((t) => shipDecision(t, a)).find(Boolean) ?? 'open' }));
}
