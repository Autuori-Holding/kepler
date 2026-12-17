// Model providers for task drafts, Captain summaries and Kepler Agent: the user's own Anthropic or OpenAI key, or any
// OpenAI-compatible server (Ollama, LM Studio, OpenRouter). Each adapter turns one list of chat turns into one reply.
// The private overlay's model is a provider too, but it runs on the agent connection's token (convex/ai.ts generate).
// A turn's images and PDFs (a plain chat's) go in each API's own format: base64 blocks for Anthropic, data URLs for OpenAI.
import { fetchText, MB } from '../net';
import { ProviderError } from './shared';
import type { ReasoningMode } from '../../src/shared/capyModels';
import type { FunctionSpec } from '../../src/shared/webSearch';
import { tagCallsInText, toolCallsInText, withoutToolCalls } from '../../src/shared/toolCallText';
import { RepeatGuard } from '../../src/shared/toolLoop';

export type ModelKind = 'anthropic' | 'openai' | 'openaiCompatible';
/** An image or PDF going to the model with its turn (a plain chat's, src/shared/chatFiles.ts), its bytes as base64. */
export interface TurnFile { type: string; name: string; data: string }
export interface ChatTurn { role: 'system' | 'user' | 'assistant'; content: string; files?: TurnFile[] }
/** `effort`: the reasoning effort a plain chat picked, in Capy's names; each provider gets its own field for it (generate). */
export interface GenerateOptions { effort?: ReasoningMode; maxTokens?: number }
/** `claude`: a Claude model wrote it, so a task draft can say so. `cost` in USD when the provider reports it. */
export interface Generated { text: string | null; claude: boolean; finish: string | null; cost: number | null }
export interface ModelEndpoint { kind: ModelKind; apiKey: string; baseUrl?: string; model: string }
/**
 * Functions a reply may call (a plain chat's web tools): `run` answers one call as the text the model reads next, and
 * `rounds` is how many model turns may call them before the next one has to answer.
 */
export interface ToolKit { specs: FunctionSpec[]; rounds: number; run(name: string, args: Record<string, unknown>): Promise<string> }

/** An OpenAI-compatible server that refused a request carrying tools, so the reply runs on the text protocol instead (textTools). */
export class ToolsRefused extends Error {}

export const KIND_NAMES: Record<ModelKind, string> = { anthropic: 'Anthropic', openai: 'OpenAI', openaiCompatible: 'OpenAI-compatible' };

const ANTHROPIC = 'https://api.anthropic.com/v1';
const OPENAI = 'https://api.openai.com/v1';
const MAX_TOKENS = 4096;
/** Room for a reply that thinks first: thinking counts toward the output limit. */
const THINKING_TOKENS = 16_384;

/** An OpenAI-compatible base URL as typed (https, or http for a local server: see urlRefusal; no trailing slash), or null when it isn't one. */
export function cleanBaseUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString().replace(/\/+$/, '') : null;
  } catch {
    return null;
  }
}

function headers(e: Pick<ModelEndpoint, 'kind' | 'apiKey'>): Record<string, string> {
  if (e.kind === 'anthropic') return { 'x-api-key': e.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' };
  return { 'content-type': 'application/json', ...(e.apiKey ? { authorization: `Bearer ${e.apiKey}` } : {}) };
}

const root = (e: Pick<ModelEndpoint, 'kind' | 'baseUrl'>): string => (e.kind === 'anthropic' ? ANTHROPIC : e.kind === 'openai' ? OPENAI : e.baseUrl ?? '');

const REPLY_MS = 120_000;
/** A reply at High effort or above can think for minutes, inside Convex's ten-minute action limit. */
const DEEP_REPLY_MS = 480_000;

/**
 * A reply can take a while to write, so a request has two minutes (eight at High effort and above); listing models gets `timeoutMs` instead. An error
 * from Anthropic or OpenAI keeps their message; one from a server at a user's URL says only its status.
 */
async function send<T>(e: Pick<ModelEndpoint, 'kind' | 'apiKey' | 'baseUrl'>, path: string, body?: unknown, timeoutMs = REPLY_MS): Promise<T> {
  const name = KIND_NAMES[e.kind];
  const init = body === undefined ? { headers: headers(e) } : { method: 'POST', headers: headers(e), body: JSON.stringify(body) };
  const { res, text } = await fetchText(`${root(e)}${path}`, init, { name, timeoutMs, maxBytes: 4 * MB, userUrl: e.kind === 'openaiCompatible' });
  if (!res.ok) {
    let message = '';
    if (e.kind !== 'openaiCompatible') {
      message = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
        message = (typeof j.error === 'string' ? j.error : j.error?.message) ?? j.message ?? message;
      } catch { /* not JSON */ }
    }
    const what = res.status === 401 || res.status === 403 ? 'refused the key' : `answered ${res.status}`;
    throw new ProviderError(`${name} ${what}${message ? `: ${message}` : ''}`, res.status, undefined, Number(res.headers.get('retry-after')) || undefined);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError(`${name} sent an unreadable reply`, 502);
  }
}

/** Turns with their files as a line of text instead, for a model that reads text only. */
export const textOnly = (messages: ChatTurn[], kinds: (f: TurnFile) => boolean = () => true): ChatTurn[] =>
  messages.map(({ files, ...m }) => {
    const kept = files?.filter((f) => !kinds(f)) ?? [], gone = files?.filter(kinds) ?? [];
    const note = gone.length ? `(Attached ${gone.map((f) => f.name).join(', ')}, which this model can’t read.)` : '';
    return { ...m, content: [m.content, note].filter(Boolean).join('\n\n'), ...(kept.length ? { files: kept } : {}) };
  });

const dataUrl = (f: TurnFile) => `data:${f.type};base64,${f.data}`;
const isPdf = (f: TurnFile) => f.type === 'application/pdf';

type AnthropicBlock = { type: 'text'; text: string } | { type: 'image' | 'document'; source: { type: 'base64'; media_type: string; data: string } };
const blocks = (c: string | AnthropicBlock[]): AnthropicBlock[] => (typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : c);

/** A turn as Anthropic's content: its text, or with files its images and PDFs as base64 blocks ahead of the text. */
const anthropicContent = (m: ChatTurn): string | AnthropicBlock[] =>
  m.files?.length ? [...m.files.map((f): AnthropicBlock => ({ type: isPdf(f) ? 'document' : 'image', source: { type: 'base64', media_type: f.type, data: f.data } })), ...blocks(m.content)] : m.content;

/** Anthropic takes the system prompt apart and wants user and assistant turns to alternate, starting with the user. */
function anthropicTurns(messages: ChatTurn[]): { system: string; turns: { role: 'user' | 'assistant'; content: string | AnthropicBlock[] }[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const turns: { role: 'user' | 'assistant'; content: string | AnthropicBlock[] }[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const last = turns[turns.length - 1], content = anthropicContent(m);
    if (last?.role !== m.role) turns.push({ role: m.role, content });
    else if (typeof last.content === 'string' && typeof content === 'string') last.content += `\n\n${content}`;
    else last.content = [...blocks(last.content), ...blocks(content)];
  }
  if (turns[0]?.role !== 'user') turns.unshift({ role: 'user', content: '(start)' });
  return { system, turns };
}

/** A turn as OpenAI's Responses input: its text, or with files its images and PDFs as data URLs ahead of the text. */
const openaiContent = (m: ChatTurn) =>
  m.files?.length
    ? [...m.files.map((f) => (isPdf(f) ? { type: 'input_file', filename: f.name, file_data: dataUrl(f) } : { type: 'input_image', image_url: dataUrl(f) })), ...(m.content ? [{ type: 'input_text', text: m.content }] : [])]
    : m.content;

/** A turn as Chat Completions takes it: images as image_url parts; a PDF, which that API has no part for, is named in the text. */
function compatTurn(turn: ChatTurn) {
  const [m] = textOnly([turn], isPdf);
  return m.files?.length ? { role: m.role, content: [...(m.content ? [{ type: 'text', text: m.content }] : []), ...m.files.map((f) => ({ type: 'image_url', image_url: { url: dataUrl(f) } }))] } : { role: m.role, content: m.content };
}

/** Reasoning models take an effort; others refuse the field. Only for a request that picked none. */
const reasons = (model: string) => /^(o\d|gpt-5)/.test(model);

/**
 * An effort in the provider's own words. Anthropic's output_config.effort takes low to max, so the levels below low run
 * at low; OpenAI's reasoning.effort and reasoning_effort take Capy's names, with none for instant.
 */
export function providerEffort(kind: ModelKind, effort: ReasoningMode): string {
  if (kind === 'anthropic') return effort === 'none' || effort === 'instant' || effort === 'minimal' ? 'low' : effort;
  return effort === 'instant' ? 'none' : effort;
}

const deep = (effort: ReasoningMode | undefined) => effort === 'high' || effort === 'xhigh' || effort === 'max';

const argsOf = (raw: unknown): Record<string, unknown> => {
  if (raw && typeof raw === 'object') return raw as Record<string, unknown>;
  try {
    const j = JSON.parse(String(raw ?? '{}')) as unknown;
    return j && typeof j === 'object' ? (j as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const MAX_NATIVE_CALLS = 10;
/** A body a model wrote where the argument goes when it had nothing to put there. */
const PLACEHOLDER = /^(?:undefined|null|value|query|url|input|\.\.\.)$/i;

/** The text protocol's call for a function: its one argument between tags named for it, <web_search>query</web_search>. */
const callTag = (t: FunctionSpec) => `<${t.name}>${t.parameters.required[0] ?? 'input'}</${t.name}>`;

const argKey = (spec: FunctionSpec) => spec.parameters.required[0] ?? 'input';

/**
 * A markup call's arguments shaped for a declared tool. One-argument tools accept a wrong or absent parameter name
 * (models write query, q or input): the single value goes under the tool's own key. A JSON object in an
 * args/arguments/input wrapper is unwrapped; other objects pass through for the tool to validate.
 */
function markupArgs(spec: FunctionSpec, raw: Record<string, unknown>, body?: string): Record<string, unknown> | null {
  const key = argKey(spec);
  if (body !== undefined) {
    const stripped = body.replace(new RegExp('^' + key.replace(/[^\w]/g, '') + '["\']?\\s*>\\s*'), '').trim();
    return stripped && !PLACEHOLDER.test(stripped) ? { [key]: stripped } : null;
  }
  const keys = Object.keys(raw);
  if (keys.length === 1 && /^(?:args|arguments|input)$/.test(keys[0]!)) {
    const inner = raw[keys[0]!];
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const object = inner as Record<string, unknown>;
      if (Object.keys(object).length) return object;
    }
  }
  if (keys.includes(key)) return raw;
  const props = Object.keys(spec.parameters.properties);
  if (keys.length && keys.every((k) => props.includes(k))) return raw;
  if (keys.length === 1 && spec.parameters.required.length <= 1) {
    const one = raw[keys[0]!];
    if (typeof one === 'string') {
      const text = one.trim();
      if (text && !PLACEHOLDER.test(text)) return { [key]: text };
    } else if (one !== undefined && one !== null) {
      return { [key]: one };
    }
  }
  return raw;
}

/**
 * The declared tool calls a reply wrote as text instead of in its gateway's structured tool call, and the visible
 * prose with that markup removed. Only declared names run; code examples are ignored. Bare invoke bodies are the
 * weaker form, used only when the reply has no proper call.
 */
export function toolTextResult(text: string, specs: FunctionSpec[], limit = 3): { calls: { name: string; args: Record<string, unknown> }[]; text: string } {
  const names = specs.map((s) => s.name), byName = new Map(specs.map((s) => [s.name, s] as const));
  const direct: { name: string; args: Record<string, unknown> }[] = [], bare: { name: string; args: Record<string, unknown> }[] = [];
  for (const c of tagCallsInText(text, names)) {
    const spec = byName.get(c.name);
    if (!spec) continue;
    const args = markupArgs(spec, c.args, c.body);
    if (args) direct.push({ name: spec.name, args });
  }
  for (const c of toolCallsInText(text)) {
    const spec = byName.get(c.name);
    if (!spec) continue;
    const args = markupArgs(spec, c.args, c.body);
    if (!args) continue;
    (c.body !== undefined ? bare : direct).push({ name: spec.name, args });
  }
  const picked = direct.length ? direct : bare;
  return { calls: picked.slice(0, limit), text: withoutToolCalls(text, names) };
}

/**
 * One reply. With `tools`, each provider calls them in its own format until the model answers or `tools.rounds` model
 * turns have called them, and the turn after that may not: Anthropic's tool_use and tool_result blocks, the Responses
 * API's function_call and function_call_output items, Chat Completions' tool_calls and tool messages. An
 * OpenAI-compatible server that refuses the tools field throws ToolsRefused. A reply whose declared tool calls leaked
 * as text markup instead of structured calls is decoded and run the same way, on every provider, and the same repeated
 * call breaker stops a looping model after REPEAT_LIMIT identical calls with the same result.
 */
export async function generate(e: ModelEndpoint, messages: ChatTurn[], o: GenerateOptions = {}, tools?: ToolKit): Promise<Generated> {
  const effort = o.effort && providerEffort(e.kind, o.effort);
  const maxTokens = effort ? Math.max(o.maxTokens ?? MAX_TOKENS, THINKING_TOKENS) : o.maxTokens ?? MAX_TOKENS;
  const timeout = deep(o.effort) ? DEEP_REPLY_MS : REPLY_MS;
  const rounds = tools ? tools.rounds : 0;
  const specsList = tools?.specs ?? [];
  const guard = new RepeatGuard();
  if (e.kind === 'anthropic') {
    const { system, turns } = anthropicTurns(messages);
    const thinking = effort === 'xhigh' || effort === 'max' ? { thinking: { type: 'adaptive' } } : {};
    const convo: { role: 'user' | 'assistant'; content: unknown }[] = [...turns];
    const specs = tools?.specs.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    let stopped = false;
    for (let round = 0; ; round++) {
      const last = stopped || round >= rounds;
      const r = await send<{ content?: { type: string; text?: string; id?: string; name?: string; input?: unknown }[]; stop_reason?: string | null }>(e, '/messages', { model: e.model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: convo, ...(specs ? { tools: specs, tool_choice: { type: last ? 'none' : 'auto' } } : {}), ...(effort ? { output_config: { effort }, ...thinking } : {}) }, timeout);
      const content = r.content ?? [], native = content.filter((c) => c.type === 'tool_use');
      const text = content.filter((c) => c.type === 'text').map((c) => c.text ?? '').join('');
      if (tools && !last) {
        let calls: { id?: string; name: string; args: Record<string, unknown> }[] = [];
        let assistant: unknown = content;
        if (native.length) {
          calls = native.map((u) => ({ id: u.id, name: u.name ?? '', args: argsOf(u.input) }));
        } else if (text) {
          const leaked = toolTextResult(text, specsList, MAX_NATIVE_CALLS);
          if (leaked.calls.length) {
            calls = leaked.calls.map((c, i) => ({ id: `leak_${round}_${i}`, name: c.name, args: c.args }));
            assistant = [...(leaked.text ? [{ type: 'text', text: leaked.text }] : []), ...calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args }))];
          }
        }
        if (calls.length) {
          convo.push({ role: 'assistant', content: assistant });
          const results: { type: 'tool_result'; tool_use_id?: string; content: string }[] = [];
          for (const c of calls) results.push({ type: 'tool_result', tool_use_id: c.id, content: await guard.run(c.name, c.args, () => tools.run(c.name, c.args)) });
          convo.push({ role: 'user', content: results });
          if (guard.stopped) stopped = true;
          continue;
        }
      }
      return { text: text || null, claude: true, finish: r.stop_reason ?? null, cost: null };
    }
  }
  if (e.kind === 'openai') {
    const instructions = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const reasoning = effort ? { reasoning: { effort } } : reasons(e.model) ? { reasoning: { effort: 'low' } } : {};
    const input: unknown[] = messages.filter((m) => m.role !== 'system').map((m) => ({ role: m.role, content: openaiContent(m) }));
    const specs = tools?.specs.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
    let stopped = false;
    for (let round = 0; ; round++) {
      const last = stopped || round >= rounds;
      const r = await send<{ status?: string; incomplete_details?: { reason?: string } | null; output?: { type: string; call_id?: string; name?: string; arguments?: string; content?: { type: string; text?: string }[] }[] }>(e, '/responses', {
        model: e.model,
        ...(instructions ? { instructions } : {}),
        input,
        max_output_tokens: maxTokens,
        ...reasoning,
        ...(specs ? { tools: specs, tool_choice: last ? 'none' : 'auto', ...('reasoning' in reasoning ? { include: ['reasoning.encrypted_content'] } : {}) } : {}),
        store: false,
      }, timeout);
      const output = r.output ?? [], native = output.filter((x) => x.type === 'function_call');
      const text = output.filter((x) => x.type === 'message').flatMap((x) => x.content ?? []).filter((c) => c.type === 'output_text').map((c) => c.text ?? '').join('');
      if (tools && !last) {
        let calls: { call_id?: string; name: string; args: Record<string, unknown> }[] = [];
        if (native.length) {
          calls = native.map((c) => ({ call_id: c.call_id, name: c.name ?? '', args: argsOf(c.arguments) }));
          input.push(...output);
        } else if (text) {
          const leaked = toolTextResult(text, specsList, MAX_NATIVE_CALLS);
          if (leaked.calls.length) {
            if (leaked.text) input.push({ role: 'assistant', content: leaked.text });
            calls = leaked.calls.map((c, i) => ({ call_id: `leak_${round}_${i}`, name: c.name, args: c.args }));
            input.push(...calls.map((c) => ({ type: 'function_call', call_id: c.call_id, name: c.name, arguments: JSON.stringify(c.args) })));
          }
        }
        if (calls.length) {
          for (const c of calls) input.push({ type: 'function_call_output', call_id: c.call_id, output: await guard.run(c.name, c.args, () => tools.run(c.name, c.args)) });
          if (guard.stopped) stopped = true;
          continue;
        }
      }
      return { text: text || null, claude: false, finish: r.incomplete_details?.reason ?? r.status ?? null, cost: null };
    }
  }
  const convo: unknown[] = messages.map(compatTurn);
  const specs = tools?.specs.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  let cost: number | null = null, stopped = false;
  for (let round = 0; ; round++) {
    const last = stopped || round >= rounds;
    type Call = { id?: string; type?: string; function?: { name?: string; arguments?: string } };
    let r: { choices?: { message?: { content?: string | null; tool_calls?: Call[] }; finish_reason?: string | null }[]; usage?: { cost?: number } };
    try {
      r = await send(e, '/chat/completions', { model: e.model, messages: convo, max_tokens: maxTokens, ...(effort ? { reasoning_effort: effort } : {}), ...(specs ? { tools: specs, tool_choice: last ? 'none' : 'auto' } : {}) }, timeout);
    } catch (err) {
      if (specs && round === 0 && err instanceof ProviderError && (err.status === 400 || err.status === 404 || err.status === 422)) throw new ToolsRefused(err.message);
      throw err;
    }
    if (typeof r.usage?.cost === 'number') cost = (cost ?? 0) + r.usage.cost;
    const choice = r.choices?.[0], message = choice?.message;
    const content = message?.content ?? '', native = message?.tool_calls ?? [];
    if (tools && !last) {
      let calls: Call[] = native;
      let assistant = content;
      if (!native.length && content) {
        const leaked = toolTextResult(content, specsList, MAX_NATIVE_CALLS);
        if (leaked.calls.length) {
          calls = leaked.calls.map((c, i) => ({ id: `leak_${round}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
          assistant = leaked.text;
        }
      }
      if (calls.length) {
        convo.push({ role: 'assistant', content: assistant, tool_calls: calls });
        for (const c of calls) {
          const name = c.function?.name ?? '', args = argsOf(c.function?.arguments);
          convo.push({ role: 'tool', tool_call_id: c.id, content: await guard.run(name, args, () => tools.run(name, args)) });
        }
        if (guard.stopped) stopped = true;
        continue;
      }
    }
    return { text: content || null, claude: /claude/i.test(e.model), finish: choice?.finish_reason ?? null, cost };
  }
}

/** The calls in a reply on the text protocol, at most 3 (the same decoder native tool routes use). */
export function textCalls(text: string, specs: FunctionSpec[]): { name: string; args: Record<string, unknown> }[] {
  return toolTextResult(text, specs, 3).calls;
}

/**
 * Tools for a model that has no tool calling (the house model, a server that refused them): the system prompt says
 * how to call each one as a tag, a reply that holds calls gets their results back as the next user turn, and the turn
 * after `tools.rounds` such replies is told to answer. Works on any model that follows instructions. A reply that only
 * tried to call one, in a form that can't run, is told the form once and goes again, instead of becoming the answer.
 * The same repeated call breaker as the native loops stops a model that keeps asking the identical call.
 */
export async function textTools(ask: (messages: ChatTurn[]) => Promise<Generated | null>, messages: ChatTurn[], tools: ToolKit): Promise<Generated | null> {
  const how = [
    'You call a tool by replying with only the call, in this exact form, and nothing else:',
    ...tools.specs.map((t) => `${callTag(t)}  (${t.description})`),
    'You may put up to 3 calls in one reply, each on its own line. Their results come back in the next message. Once you have what you need, reply with your answer and no calls.',
  ].join('\n');
  const convo: ChatTurn[] = [{ role: 'system', content: [messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n'), how].filter(Boolean).join('\n\n') }, ...messages.filter((m) => m.role !== 'system')];
  const retry = `That call wasn’t in the form asked for, so it didn’t run. Call a tool exactly as ${tools.specs.map(callTag).join(' or ')}, or answer.`;
  const guard = new RepeatGuard();
  let retried = false, stopped = false;
  for (let round = 0; ; round++) {
    const last = stopped || round >= tools.rounds;
    const r = await ask(last ? [...convo.slice(0, -1), { ...convo[convo.length - 1]!, content: `${convo[convo.length - 1]!.content}\n\nAnswer now from what you have. Don't call any more tools.` }] : convo);
    const decoded = r?.text ? toolTextResult(r.text, tools.specs, 3) : { calls: [], text: '' };
    const calls = decoded.calls, shown = decoded.text;
    if (r?.text && !last && !calls.length && !shown && !retried) {
      retried = true;
      convo.push({ role: 'assistant', content: r.text }, { role: 'user', content: retry });
      continue;
    }
    if (!r || last || !calls.length) return r && r.text ? { ...r, text: shown || null } : r;
    convo.push({ role: 'assistant', content: r.text! });
    const results: string[] = [];
    for (const c of calls) results.push(`${c.name}(${JSON.stringify(Object.values(c.args)[0])}):\n${await guard.run(c.name, c.args, () => tools.run(c.name, c.args))}`);
    convo.push({ role: 'user', content: `Tool results:\n\n${results.join('\n\n')}` });
    if (guard.stopped) stopped = true;
  }
}

/** The models the key can use, newest first as the provider lists them. Also proves the key and the URL work. */
export async function listModels(e: Pick<ModelEndpoint, 'kind' | 'apiKey' | 'baseUrl'>): Promise<string[]> {
  const r = await send<{ data?: { id?: string }[] }>(e, e.kind === 'anthropic' ? '/models?limit=100' : '/models', undefined, 20_000);
  const ids = (r.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string' && !!id);
  return e.kind === 'openai' ? ids.filter((id) => /^(gpt-|o\d|chatgpt-)/.test(id) && !/(audio|realtime|transcribe|tts|image|search)/.test(id)) : ids;
}

/** The model a new connection starts on: a Sonnet or a mainstream GPT when the list has one, else the first listed. */
export function suggestModel(kind: ModelKind, models: string[]): string | null {
  const like = kind === 'anthropic' ? /sonnet/ : kind === 'openai' ? /^gpt-\d(\.\d)?$/ : null;
  return (like && models.find((m) => like.test(m))) || models[0] || null;
}
