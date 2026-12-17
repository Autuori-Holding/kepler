// Tool calls a model wrote as text instead of in the format it was asked for. A model reached without native tools (the
// house model, a server that refuses them, Kepler Agent's JSON steps on every route) or a local/open-weight model on a
// native tool route sometimes falls back to the markup it was trained to call tools with: Anthropic's invoke and
// parameter tags, the tool_call tag Qwen, Hermes and others use, or Qwen's XML function/parameter tags. Kepler reads
// those calls so they run (shared/agent.ts parseStep, providers/models.ts generate and textTools), and never shows the
// markup: every reply is saved (agent.finish) and drawn without it, even when the reply stops partway through a tag.
// Markup inside a code block or inline code is left alone, so an answer about the syntax still reads.

/** `body` is what an invoke with no parameter tags holds as plain text, such as <invoke name="web_search">a query</invoke>. */
export interface TextCall { name: string; args: Record<string, unknown>; body?: string }

const INVOKE = /<(?:[a-z]+:)?invoke\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/(?:[a-z]+:)?invoke\s*>/gi;
const PARAMETER = /<(?:[a-z]+:)?parameter\s+name\s*=\s*["']([^"']+)["']\s*>([\s\S]*?)<\/(?:[a-z]+:)?parameter\s*>/gi;
const TOOL_CALL = /<tool_call>([\s\S]*?)<\/tool_call>/gi;
const QWEN_FUNCTION = /<(?:[a-z]+:)?function\s*=\s*["']?([A-Za-z0-9_.:-]+)["']?\s*>([\s\S]*?)<\/(?:[a-z]+:)?function\s*>/gi;
const QWEN_PARAMETER = /<(?:[a-z]+:)?parameter\s*=\s*["']?([A-Za-z0-9_.:-]+)["']?\s*>([\s\S]*?)<\/(?:[a-z]+:)?parameter\s*>/gi;
/** Any whole invoke, named or not, for taking it out. */
const ANY_INVOKE = /<(?:[a-z]+:)?invoke\b[^>]*>[\s\S]*?<\/(?:[a-z]+:)?invoke\s*>/gi;
/** What's left once whole calls are gone: wrapper tags, stray parameters, a call cut off before it closed, stray closers. */
const LEFTOVERS = [
  /<\/?(?:[a-z]+:)?function_calls\s*>/gi,
  PARAMETER,
  /<(?:[a-z]+:)?function\s*=\s*[^>]*>[\s\S]*?<\/(?:[a-z]+:)?function\s*>/gi,
  QWEN_PARAMETER,
  /<(?:[a-z]+:)?invoke\b[\s\S]*$/i,
  /<(?:[a-z]+:)?parameter\b[\s\S]*$/i,
  /<(?:[a-z]+:)?function\s*=[\s\S]*$/i,
  /<(?:[a-z]+:)?parameter\s*=[\s\S]*$/i,
  /<tool_call>[\s\S]*$/i,
  /<\/(?:(?:[a-z]+:)?invoke|(?:[a-z]+:)?parameter|(?:[a-z]+:)?function|tool_call)\s*>/gi,
];
const MARKUP = /<\/?(?:[a-z]+:)?(?:invoke|parameter|function_calls|tool_call)\b|<(?:[a-z]+:)?function\s*=|<(?:[a-z]+:)?parameter\s*=/i;
/** A tag the reply stopped in the middle of, at its very end, such as "<", "</", "</inv" or '<parameter name="q'. */
const CUT_TAG = /<\/?(?:[a-z_][\w:.-]*(?:[\s=][^<>]*)?)?$/i;
/** Fenced code blocks (an unclosed one runs to the end) and inline code. */
const CODE = /(\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|\x60[^\x60\n]+\x60)/;

/** The text with each stretch outside code passed through change. */
const outsideCode = (text: string, change: (prose: string) => string): string => text.split(CODE).map((part, i) => (i % 2 ? part : change(part))).join('');

/** A parameter's value: JSON when it reads as an object, list, number or true/false/null, else the text. */
function value(raw: string): unknown {
  const s = raw.trim();
  if (/^(?:[[{]|-?\d+(?:\.\d+)?$|true$|false$|null$)/.test(s)) {
    try {
      return JSON.parse(s);
    } catch { /* text after all */ }
  }
  return s;
}

/** An object, or a JSON string of one; anything else is no arguments. */
function record(v: unknown): Record<string, unknown> {
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** A Qwen XML function call's body as the call: its <parameter=key> tags, or a JSON object when it has none. */
function qwenCall(name: string, body: string): TextCall {
  const params = [...body.matchAll(QWEN_PARAMETER)].map((p) => [p[1]!.trim(), value(p[2]!)] as const);
  if (params.length) return { name, args: Object.fromEntries(params) };
  const text = body.trim(), json = record(text);
  return Object.keys(json).length ? { name, args: json } : { name, args: {}, ...(text ? { body: text } : {}) };
}

/** The calls a reply wrote as markup, in order, outside code. */
export function toolCallsInText(text: string): TextCall[] {
  if (!MARKUP.test(text)) return [];
  const out: TextCall[] = [];
  outsideCode(text, (prose) => {
    for (const m of prose.matchAll(new RegExp(INVOKE.source + '|' + TOOL_CALL.source + '|' + QWEN_FUNCTION.source, 'gi'))) {
      if (m[1] !== undefined) {
        const params = [...m[2]!.matchAll(PARAMETER)].map((p) => [p[1]!, value(p[2]!)] as const);
        if (!params.length) {
          const body = m[2]!.trim(), json = record(body);
          out.push(Object.keys(json).length ? { name: m[1].trim(), args: json } : { name: m[1].trim(), args: {}, ...(body ? { body } : {}) });
          continue;
        }
        const [only] = params, wrapped = params.length === 1 && /^(?:args|arguments|input)$/.test(only![0]) && record(only![1]);
        out.push({ name: m[1].trim(), args: wrapped && Object.keys(wrapped).length ? wrapped : Object.fromEntries(params) });
        continue;
      }
      if (m[3] !== undefined) {
        const qwen = [...m[3]!.matchAll(QWEN_FUNCTION)];
        if (qwen.length) {
          for (const q of qwen) out.push(qwenCall(q[1]!.trim(), q[2]!));
          continue;
        }
        const o = record(m[3]!.trim()), name = typeof o.name === 'string' ? o.name : typeof o.tool === 'string' ? o.tool : '';
        if (name) out.push({ name, args: record(o.arguments ?? o.args ?? o.parameters) });
        continue;
      }
      if (m[4] !== undefined) out.push(qwenCall(m[4]!.trim(), m[5]!));
    }
    return prose;
  });
  return out;
}

/** The calls a reply wrote with the text protocol's one-argument tags, <web_search>query</web_search>, outside code. */
export function tagCallsInText(text: string, names: readonly string[]): TextCall[] {
  const wanted = new Set(names);
  if (!wanted.size || !text.includes('<')) return [];
  const out: TextCall[] = [];
  outsideCode(text, (prose) => {
    for (const m of prose.matchAll(/<([a-z_][\w-]*)>([\s\S]*?)<\/\1\s*>/gi)) {
      if (wanted.has(m[1]!)) out.push({ name: m[1]!, args: {}, body: m[2]!.trim() });
    }
    return prose;
  });
  return out;
}

/**
 * The fields a model put in parameter tags of no named call (an invoke with no tool name, or parameters on their own),
 * outside code, such as {calls, note}: the answer it was asked for, wrapped in markup. Null when there are none.
 */
export function fieldsInMarkup(text: string): Record<string, unknown> | null {
  if (!MARKUP.test(text)) return null;
  let out: Record<string, unknown> | null = null;
  outsideCode(text, (prose) => {
    for (const p of prose.replace(INVOKE, '').matchAll(PARAMETER)) (out ??= {})[p[1]!] = value(p[2]!);
    return prose;
  });
  return out;
}

/**
 * A reply without any tool-call markup outside code, and without a tag it stopped partway through; empty when the markup
 * was all it had. `tags` are more tag names to take out the same way, whole or cut off: a plain chat's web tools, which
 * its text protocol calls as <web_search>query</web_search> (convex/providers/models.ts textTools).
 */
export function withoutToolCalls(text: string, tags: readonly string[] = []): string {
  const names = tags.map((t) => t.replace(/[^\w-]/g, '')).filter(Boolean).join('|');
  const own = names ? [new RegExp('<(' + names + ')>[\\s\\S]*?<\\/\\1\\s*>', 'g'), new RegExp('<(?:' + names + ')>[\\s\\S]*$'), new RegExp('<\\/(?:' + names + ')\\s*>', 'g')] : [];
  const parts = text.split(CODE), last = parts.length - 1;
  const cut = last % 2 === 0 && CUT_TAG.test(parts[last]!);
  if (!MARKUP.test(text) && !cut && !(names && new RegExp('<\\/?(?:' + names + ')>').test(text))) return text;
  return parts
    .map((part, i) => (i % 2 ? part : [ANY_INVOKE, TOOL_CALL, ...LEFTOVERS, ...own, ...(i === last ? [CUT_TAG] : [])].reduce((s, re) => s.replace(re, ''), part)))
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
