// How a Kepler Agent reply is drawn, shared by the Mac panel and the phone sheet.
// A task the agent talks about is a chip in the sentence: its YJ-n alone, tappable, opens the task, with the title on
// hover (Mac) or long-press (phone). Each task gets one chip, on its first mention; a later mention, or one in a list
// line that already names the task in words, is a quiet link (see tidyReply). The words carry the reply, not the chips.
// The old list under the reply was every source the answer cited: tasks, projects, Inbox items and the
// deployment's docs. Only those docs stay there: tasks live in the sentence, and a bare project or Inbox name under the
// reply read like a stray label (a grey "Firecrawl" above the buttons).
// A suggested next step is a button with a short title, at most 3, never a chip or a link row. A task in it is
// named by its title, cut short, never a bare YJ-n: the id only says which task to the agent, not to you.

import type { SourceLink } from './agent';
import { withoutToolCalls } from './toolCallText';

export const MAX_SUGGESTIONS = 3;

/** A task the reply names, as the pill shows it. `id` is the task's Convex id, which opens the task. */
export interface TaskMention {
  id: string;
  num: number;
  label: string;
  title: string;
}

/** A reply's text, a task's chip, or a quiet link to a task that already has its chip or is named in words. */
export type ReplyRun = { kind: 'text'; text: string } | { kind: 'task'; task: TaskMention } | { kind: 'ref'; task: TaskMention };

/** The tasks an answer cited, in the order it cited them. Projects, Inbox items and docs are not tasks. */
export function taskMentions(sources: readonly SourceLink[]): TaskMention[] {
  const out: TaskMention[] = [];
  for (const s of sources) {
    if (s.kind !== 'task' || out.some((t) => t.id === s.id)) continue;
    const m = /^(YJ-\d+)\s+([\s\S]+)$/.exec(s.label);
    if (!m) continue;
    out.push({ id: s.id, num: Number(m[1].slice(3)), label: m[1], title: m[2] });
  }
  return out;
}

/** Sources that still belong under the reply: the docs (kind `url`) it read, as links. */
export function footerSources(sources: readonly SourceLink[]): SourceLink[] {
  return sources.filter((s) => s.kind === 'url');
}

/** Suggested next steps as buttons: the first 3 non-empty titles, nothing more. */
export function suggestionButtons(choices: readonly string[] | undefined): string[] {
  if (!choices) return [];
  const out: string[] = [];
  for (const c of choices) {
    const t = c.trim();
    if (!t || out.includes(t)) continue;
    out.push(t);
    if (out.length === MAX_SUGGESTIONS) break;
  }
  return out;
}

/** One task's id, as it appears in prose: `YJ-27`, never glued to a word. */
const TASK_REF = /YJ-(\d+)/gi;

/**
 * Every task a reply and its buttons name, as YJ-n refs, in order. The server cites them all (convex/agent.ts), so a
 * task the model named but left out of its sources still gets its pill and its name on a button.
 */
export function namedRefs(text: string, choices: readonly string[] = []): string[] {
  const out: string[] = [];
  for (const s of [text, ...choices]) {
    for (const m of s.matchAll(TASK_REF)) {
      const ref = `YJ-${Number(m[1])}`;
      if (!out.includes(ref)) out.push(ref);
    }
  }
  return out;
}

/**
 * The tasks a reply's pills and buttons name: the ones it cited, then any other task it names by YJ-n that is one of
 * yours (`known`), as a reply from before the server cited every task it named.
 */
export function replyTasks(sources: readonly SourceLink[], text: string, choices: readonly string[] | undefined, known: readonly { _id: string; num: number; title: string }[]): TaskMention[] {
  const tasks = taskMentions(sources);
  for (const ref of namedRefs(text, choices)) {
    const num = Number(ref.slice(3)), t = tasks.some((x) => x.num === num) ? undefined : known.find((x) => x.num === num);
    if (t) tasks.push({ id: t._id, num, label: ref, title: t.title });
  }
  return tasks;
}

/**
 * A task id that draws as a quiet link instead of a chip. Its hyphen is U+2011, so it passes through the Markdown as
 * plain text, replyRuns tells it from a chip, and only the drawn label ever reaches the screen or the clipboard.
 */
const QUIET = '\u2011';
const ANY_REF = /YJ([-\u2011])(\d+)/gi;

const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/;

const words = (s: string) => s.toLowerCase().replace(/yj-\d+/g, ' ').split(/[^a-z0-9$]+/).filter(Boolean);

/**
 * Whether a list line already names a task in words: two of the title's words in a row ("Startup program" for
 * "Startup program ($30k) launch visual"), or a one-word title whole.
 */
export function namesTask(line: string, title: string): boolean {
  const t = words(title), at = ` ${words(line).join(' ')} `;
  if (t.length === 1) return t[0].length > 2 && at.includes(` ${t[0]} `);
  return t.slice(1).some((w, i) => at.includes(` ${t[i]} ${w} `));
}

/** Each line of a reply with the whole list item it belongs to (its continuation lines too), or null outside a list. */
function lineItems(lines: readonly string[]): (string | null)[] {
  const out: (string | null)[] = [];
  for (let i = 0; i < lines.length; ) {
    if (!LIST_LINE.test(lines[i])) {
      out.push(null);
      i++;
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end].trim() && !LIST_LINE.test(lines[end])) end++;
    const item = lines.slice(i, end).join(' ');
    for (; i < end; i++) out.push(item);
  }
  return out;
}

/**
 * A reply as the apps draw it. A task's YJ-n comes out of bold, and each task gets one chip: at its first mention,
 * unless that mention is in a list line that already names the task in words. Every other mention of a task the
 * reply cites becomes a quiet link, however often the model repeats it. Tool-call markup a model wrote as text is
 * never drawn (shared/toolCallText.ts), even in a reply saved before the server dropped it.
 */
export function tidyReply(text: string, tasks: readonly TaskMention[]): string {
  const byNum = new Map(tasks.map((t) => [t.num, t]));
  const chipped = new Set<number>();
  const lines = withoutToolCalls(text).replace(/(\*\*|__)(YJ-\d+)\1/gi, '$2').split('\n');
  const items = lineItems(lines);
  return lines
    .map((line, i) =>
      line.replace(TASK_REF, (ref, n: string) => {
        const task = byNum.get(Number(n));
        if (!task) return ref;
        const chip = !chipped.has(task.num) && !(items[i] !== null && namesTask(items[i]!, task.title));
        chipped.add(task.num);
        return chip ? ref : `${ref.slice(0, 2)}${QUIET}${n}`;
      }),
    )
    .join('\n');
}

/** How long a task's name gets on a button before it is cut at a word. */
export const BUTTON_NAME = 28;

/** A title cut at a word to at most `max` characters, with an ellipsis when cut. */
export function shortTitle(title: string, max = BUTTON_NAME): string {
  const t = title.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1), space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.:;+&/–—-]+$/, '')}…`;
}

/** A suggested next step as its button draws it. `send` is what pressing it asks, as the agent wrote it, ids and all. */
export interface ChoiceButton {
  send: string;
  label: string;
  /** The full title and id of each task the button names, for its tooltip. */
  hint?: string;
}

/** Suggested next steps as buttons, each cited task named by its short title ("Open Holiday flights visual"). */
export function choiceButtons(choices: readonly string[] | undefined, tasks: readonly TaskMention[]): ChoiceButton[] {
  const byNum = new Map(tasks.map((t) => [t.num, t]));
  return suggestionButtons(choices).map((send) => {
    const named: TaskMention[] = [];
    const label = send.replace(TASK_REF, (ref, n: string) => {
      const task = byNum.get(Number(n));
      if (!task) return ref;
      if (!named.includes(task)) named.push(task);
      return shortTitle(task.title);
    });
    return named.length ? { send, label, hint: named.map((t) => `${t.label} ${t.title}`).join('\n') } : { send, label };
  });
}

/**
 * Split a reply (as tidyReply leaves it) into text and the tasks it names. A `YJ-n` becomes a chip, and a quiet one a
 * link, only when that task is one the answer cited, so a stray number never opens the wrong task.
 */
export function replyRuns(text: string, tasks: readonly TaskMention[]): ReplyRun[] {
  const byNum = new Map(tasks.map((t) => [t.num, t]));
  const runs: ReplyRun[] = [];
  let at = 0;
  for (const m of text.matchAll(ANY_REF)) {
    const start = m.index ?? 0;
    const task = byNum.get(Number(m[2]));
    if (!task) continue;
    if (start > at) runs.push({ kind: 'text', text: text.slice(at, start) });
    runs.push({ kind: m[1] === QUIET ? 'ref' : 'task', task });
    at = start + m[0].length;
  }
  if (at < text.length) runs.push({ kind: 'text', text: text.slice(at) });
  else if (!runs.length) runs.push({ kind: 'text', text: '' });
  return runs;
}
