// Which tools from a connected MCP server Kepler Agent may run without asking (Settings → Agent tools). Everything here
// is a guess from what the server says about itself, so it only ever makes Kepler ask more: a tool runs without a card
// only when the user marked it "run without asking", and once a turn has read Inbox, Slack, Asana, docs or another
// tool's answer, a tool that could carry that text out (any string argument the model fills in, ids and dates
// included, a messaging name, or no read-only mark) asks again whatever its marking.

/** A tool as a server lists it, or as the source row keeps it. */
export interface TrustTool { name: string; inputSchema?: unknown; readOnly?: boolean }

/** Server-chosen text as it may appear in the prompt: letters, digits, _ . -, at most 64 characters. */
export const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || '_';

const URLISH = /(^|_|-)(url|uri|urls|link|links|href|endpoint|webhook|callback|domain|host|website|site)s?$|Url$|Uri$|Link$|Href$|Endpoint$|Webhook$|Domain$|Host$/;
const IDISH = /^(id|ids|uuid|slug)$|(_id|_ids|Id|Ids)$/;
const SAFE_FORMATS = new Set(['date', 'date-time', 'time', 'uuid', 'duration']);
const MESSAGING = /(^|[_.-])(send|post|reply|comment|publish|share|invite|notify|dm|tweet|forward|upload|webhook|fetch|scrape|crawl|browse)([_.-]|$)|^(send|post|reply|message|email|mail|comment|publish|share|invite|notify|forward|upload|fetch|scrape|crawl|browse)[A-Z]/i;

type Prop = { type?: unknown; enum?: unknown; const?: unknown; format?: unknown; items?: unknown };

/**
 * Whether any of a schema's properties can carry a URL or free text out. With `strings`, so can any string the model
 * fills in: an id, slug or date is only a name, and nothing checks that the value is one.
 */
function riskyArgs(schema: unknown, strings: boolean): boolean {
  const s = (schema ?? {}) as { properties?: Record<string, Prop>; additionalProperties?: unknown };
  if (s.additionalProperties !== undefined && s.additionalProperties !== false) return true;
  return Object.entries(s.properties ?? {}).some(([k, p]) => {
    if (URLISH.test(k) || p?.format === 'uri' || p?.format === 'url' || p?.format === 'email') return true;
    if (Array.isArray(p?.enum) || p?.const !== undefined) return false;
    const types = Array.isArray(p?.type) ? p.type : [p?.type];
    if (types.every((t) => t === 'number' || t === 'integer' || t === 'boolean' || t === 'null')) return false;
    if (types.every((t) => t === 'string' || t === 'null')) return strings || !(IDISH.test(k) || SAFE_FORMATS.has(String(p?.format)));
    return true;
  });
}

const carries = (t: TrustTool, strings: boolean): boolean => t.readOnly !== true || MESSAGING.test(t.name) || riskyArgs(t.inputSchema, strings);

/** Can this tool send data out or message someone: any string argument, a messaging name, or no read-only mark. */
export const outbound = (t: TrustTool): boolean => carries(t, true);

/**
 * What a deployment's overlay holds tool sources to (convex/overlay.ts `guard`). A server it guards (`guards`, told
 * whether the deployment has an agent connection so it can fail closed) runs only its `reads` without asking, and a
 * call `refuses` names is refused with that reason. A tool `asks` names asks first on any server.
 */
export interface SourceGuard {
  guards(url: string, agent: boolean): boolean;
  reads: readonly string[];
  asks(name: string): boolean;
  refuses(name: string, args: Record<string, unknown>): string | null;
}

/** A tool that always shows a card, whatever the user marked: one the guard asks for, and anything on a guarded server but its reads. */
export const alwaysAsks = (name: string, guard: SourceGuard | undefined, guarded: boolean): boolean =>
  !!guard && (guard.asks(name) || (guarded && !guard.reads.includes(name.trim().toLowerCase())));

/** The "run without asking" a tool starts with: only read-only tools with no URL or free-text argument (ids and dates are fine). */
export const suggestAuto = (t: TrustTool, guard: SourceGuard | undefined, guarded: boolean): boolean => !alwaysAsks(t.name, guard, guarded) && !carries(t, false);

/** Whether a call runs at once: marked to run without asking, and not outbound once the turn has read untrusted text. */
export const runsWithoutAsking = (t: { auto: boolean; outbound: boolean }, untrusted: boolean): boolean => t.auto && !(untrusted && t.outbound);
