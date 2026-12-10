/**
 * Reads a swarm's board off disk for the panel.
 *
 * The same files `crates/swarm-board` writes, read with the same rules:
 *
 * - `board.jsonl` is append-only, one post per line. A final line with no newline is a write cut
 *   short by a crash and is ignored; a broken line in the middle is an error that names its number.
 * - `members.json` carries the roster and a read cursor per member. Unknown fields are ignored here
 *   and kept by the Rust side, which is the one that writes the file.
 * - `plan.json` is the Overview when there is no narrator.
 *
 * The desktop never writes any of them: a board is the record of a run, not a form.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

import type {
  SwarmBoardPost,
  SwarmBoardSummary,
  SwarmBoardView,
  SwarmChannelView,
  SwarmEdgeView,
  SwarmGoal,
  SwarmMemberState,
  SwarmMemberView,
  SwarmPlanView,
} from '../shared/swarmBoard';

const MAIN = 'main';
const ALL = 'all';
const ALL_CHANNELS = '*';

interface RawMember {
  role?: string;
  wake_mode?: string;
  channels?: string[];
  last_read_seq?: number;
  model?: string;
  killed?: boolean;
}

interface RawControl {
  op?: string;
  channel?: string;
  topic?: string;
  members?: string[];
}

interface RawMessage {
  seq: number;
  agent?: string;
  text?: string;
  time?: string;
  kind?: string;
  channel?: string;
  control?: RawControl;
}

interface RawRoster {
  title?: string;
  members?: Record<string, RawMember>;
}

export class SwarmBoardNotFound extends Error {
  constructor(public readonly id: string) {
    super(`No swarm board named ${id}`);
    this.name = 'SwarmBoardNotFound';
  }
}

export class SwarmBoardCorrupt extends Error {
  constructor(public readonly file: string, public readonly line: number, reason: string) {
    super(`${file}, line ${line}: ${reason}`);
    this.name = 'SwarmBoardCorrupt';
  }
}

/** Where boards live when the environment does not say otherwise. */
export function swarmRoot(): string {
  const configured = process.env.KEPLER_SWARM_ROOT?.trim();
  return configured && configured.length > 0 ? resolve(configured) : join(homedir(), '.kepler', 'swarms');
}

/** One directory name, inside the root and nothing else. `..`, slashes and empty are refused. */
export function resolveSwarmDir(root: string, id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new SwarmBoardNotFound(id);
  }
  const base = resolve(root);
  const dir = resolve(base, id);
  if (!dir.startsWith(base + sep)) {
    throw new SwarmBoardNotFound(id);
  }
  return dir;
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return null;
  }
}

/** Parses `board.jsonl`; a torn last line is ignored, a broken middle line is named. */
export function parseBoard(text: string, file = 'board.jsonl'): RawMessage[] {
  const complete = text.endsWith('\n');
  const lines = text.split('\n');
  if (complete) lines.pop();
  const messages: RawMessage[] = [];
  lines.forEach((line, index) => {
    if (line.trim() === '') return;
    let parsed: RawMessage;
    try {
      parsed = JSON.parse(line) as RawMessage;
    } catch (error) {
      if (index === lines.length - 1 && !complete) return;
      throw new SwarmBoardCorrupt(file, index + 1, (error as Error).message);
    }
    if (typeof parsed?.seq !== 'number' || !Number.isFinite(parsed.seq)) {
      throw new SwarmBoardCorrupt(file, index + 1, 'seq is not a number');
    }
    messages.push(parsed);
  });
  return messages;
}

const NAME_RUNE = /[\p{L}\p{N}_-]/u;

/** `@name` counts only at a word start and only when no name character follows. */
function namedToken(lowerText: string, lowerName: string): boolean {
  if (lowerName.length === 0) return false;
  let from = 0;
  while (from <= lowerText.length) {
    const at = lowerText.indexOf('@', from);
    if (at === -1) return false;
    const before = at > 0 ? [...lowerText.slice(0, at)].at(-1) ?? ' ' : ' ';
    if (!NAME_RUNE.test(before) && lowerText.startsWith(lowerName, at + 1)) {
      const after = lowerText.slice(at + 1 + lowerName.length, at + 2 + lowerName.length);
      if (after === '' || !NAME_RUNE.test(after)) return true;
    }
    from = at + 1;
  }
  return false;
}

function groupPrefix(lowerName: string): string | null {
  const match = /^(.*)-(\d+)$/.exec(lowerName);
  return match ? match[1] : null;
}

/** The members one text names, in roster order, and whether it says `@all`. */
export function mentionsIn(text: string, names: string[]): { direct: string[]; all: boolean } {
  const lower = text.toLowerCase();
  const direct = names.filter((name) => {
    const lowered = name.toLowerCase();
    if (lowered === ALL) return false;
    if (namedToken(lower, lowered)) return true;
    const prefix = groupPrefix(lowered);
    return prefix !== null && namedToken(lower, prefix);
  });
  return { direct: [...new Set(direct)], all: namedToken(lower, ALL) };
}

function roleOf(name: string, role?: string): string {
  const declared = role?.toLowerCase();
  if (declared === 'coordinator' || declared === 'worker' || declared === 'narrator' || declared === 'monitor') {
    return declared;
  }
  const base = name.split(/-(\d+)$/)[0].toLowerCase();
  if (base === 'coordinator' || base === 'narrator' || base === 'monitor') return base;
  return 'worker';
}

function stateOf(member: RawMember | undefined): SwarmMemberState {
  if (member?.killed) return 'killed';
  const wake = member?.wake_mode;
  if (wake === 'mentions' || wake === 'anything') return 'waiting';
  return 'working';
}

export function readSwarmBoard(root: string, id: string): SwarmBoardView {
  const dir = resolveSwarmDir(root, id);
  let boardText: string;
  try {
    boardText = readFileSync(join(dir, 'board.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new SwarmBoardNotFound(id);
    throw error;
  }
  const messages = parseBoard(boardText, join(id, 'board.jsonl'));
  const roster = readJson<RawRoster>(join(dir, 'members.json'));
  const plan = readJson<SwarmPlanView>(join(dir, 'plan.json'));

  const postMessages = messages.filter((message) => !message.control);
  const head = messages.reduce((max, message) => Math.max(max, message.seq), 0);
  const rosterNames = Object.keys(roster?.members ?? {});
  const authors = postMessages.map((message) => message.agent ?? '').filter(Boolean);
  const names = [...new Set([...rosterNames, ...authors])].sort((a, b) => a.localeCompare(b));

  const posts: SwarmBoardPost[] = postMessages.map((message) => {
    const named = mentionsIn(message.text ?? '', names);
    return {
      seq: message.seq,
      agent: message.agent ?? '',
      text: message.text ?? '',
      time: message.time ?? '',
      kind: message.kind,
      channel: message.channel ?? MAIN,
      mentions: named.direct,
      mentionsAll: named.all,
    };
  });

  const members: SwarmMemberView[] = names.map((name) => {
    const member = roster?.members?.[name];
    const read = typeof member?.last_read_seq === 'number' ? member.last_read_seq : 0;
    return {
      name,
      role: roleOf(name, member?.role),
      state: stateOf(member),
      wakeMode: member?.wake_mode ?? '',
      unread: Math.max(0, head - read),
      lastReadSeq: read,
      model: member?.model,
      channels: member?.channels?.length ? member.channels : [ALL_CHANNELS],
    };
  });

  const edges = buildEdges(posts, names);
  const channels = buildChannels(messages, roster?.members ?? {});
  let updatedAt = new Date(0).toISOString();
  try {
    updatedAt = statSync(join(dir, 'board.jsonl')).mtime.toISOString();
  } catch {
    // the file was just read; a missing mtime is not a reason to fail the view
  }

  return {
    id,
    title: roster?.title ?? plan?.goal?.title ?? id,
    head,
    members,
    posts,
    edges,
    channels,
    plan: normalizePlan(plan),
    updatedAt,
  };
}

function normalizePlan(plan: SwarmPlanView | null): SwarmPlanView | null {
  if (!plan || typeof plan !== 'object') return null;
  const goal = (plan.goal ?? {}) as Partial<SwarmGoal>;
  return {
    goal: { title: String(goal.title ?? ''), line: String(goal.line ?? '') },
    tasks: typeof plan.tasks === 'object' && plan.tasks !== null ? plan.tasks : {},
    threads: Array.isArray(plan.threads) ? plan.threads : [],
  };
}

/** Who named whom, how many times. `@all` reaches everyone but the sender. */
export function buildEdges(posts: SwarmBoardPost[], names: string[]): SwarmEdgeView[] {
  const counts = new Map<string, SwarmEdgeView>();
  const add = (from: string, to: string, direct: boolean, viaAll: boolean) => {
    if (from === to) return;
    const key = `${from}\u0000${to}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
      existing.direct ||= direct;
      existing.viaAll ||= viaAll;
    } else {
      counts.set(key, { from, to, count: 1, direct, viaAll });
    }
  };
  for (const post of posts) {
    for (const name of post.mentions) add(post.agent, name, true, post.mentionsAll);
    if (post.mentionsAll) {
      for (const name of names) {
        if (name !== ALL) add(post.agent, name, false, true);
      }
    }
  }
  return [...counts.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
}

export function buildChannels(
  messages: RawMessage[],
  roster: Record<string, RawMember>,
): SwarmChannelView[] {
  const channels = new Map<string, SwarmChannelView>();
  const ensure = (name: string) => {
    let channel = channels.get(name);
    if (!channel) {
      channel = { name, topic: '', archived: false, members: [] };
      channels.set(name, channel);
    }
    return channel;
  };
  ensure(MAIN);
  for (const message of messages) {
    const control = message.control;
    if (!control?.channel) continue;
    const channel = ensure(control.channel);
    if (control.op === 'create') {
      channel.topic = control.topic ?? channel.topic;
      channel.archived = false;
    } else if (control.op === 'archive') {
      channel.archived = true;
    }
  }
  for (const [name, member] of Object.entries(roster)) {
    for (const subscribed of member.channels ?? []) {
      if (subscribed === ALL_CHANNELS) continue;
      ensure(subscribed).members.push(name);
    }
  }
  return [...channels.values()].sort((a, b) => {
    if (a.name === MAIN) return -1;
    if (b.name === MAIN) return 1;
    return a.name.localeCompare(b.name);
  });
}

export function listSwarmBoards(root: string): SwarmBoardSummary[] {
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const summaries: SwarmBoardSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = join(root, entry.name);
    let text: string;
    try {
      text = readFileSync(join(dir, 'board.jsonl'), 'utf8');
    } catch {
      continue;
    }
    let messages: RawMessage[];
    try {
      messages = parseBoard(text);
    } catch {
      messages = [];
    }
    const roster = readJson<RawRoster>(join(dir, 'members.json'));
    const plan = readJson<SwarmPlanView>(join(dir, 'plan.json'));
    const head = messages.reduce((max, message) => Math.max(max, message.seq), 0);
    let updatedAt = new Date(0).toISOString();
    const boardPath = join(dir, 'board.jsonl');
    try {
      updatedAt = statSync(boardPath).mtime.toISOString();
    } catch {
      // keep the epoch; the directory was listed and the board was read, so this is rare
    }
    summaries.push({
      id: entry.name,
      title: roster?.title ?? plan?.goal?.title ?? entry.name,
      head,
      members: Object.keys(roster?.members ?? {}).length,
      updatedAt,
    });
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}
