/**
 * The swarm board as the desktop reads it.
 *
 * These shapes are the reader side of the contract `crates/swarm-board` writes: `board.jsonl`,
 * `members.json`, `plan.json`. They carry camelCase keys because the panel is TypeScript; the files
 * on disk keep the names the Rust side uses.
 */

export interface SwarmBoardPost {
  seq: number;
  agent: string;
  text: string;
  time: string;
  kind?: string;
  channel: string;
  /** Members the text names, in roster order. */
  mentions: string[];
  /** Whether the text says `@all`. */
  mentionsAll: boolean;
}

export type SwarmMemberState = 'waiting' | 'working' | 'killed';

export interface SwarmMemberView {
  name: string;
  role: string;
  state: SwarmMemberState;
  wakeMode: string;
  unread: number;
  lastReadSeq: number;
  model?: string;
  channels: string[];
}

export interface SwarmEdgeView {
  from: string;
  to: string;
  count: number;
  direct: boolean;
  viaAll: boolean;
}

export interface SwarmChannelView {
  name: string;
  topic: string;
  archived: boolean;
  members: string[];
}

export interface SwarmBoardSummary {
  id: string;
  title: string;
  head: number;
  members: number;
  updatedAt: string;
}

export interface SwarmGoal {
  title: string;
  line: string;
}

export interface SwarmPlanView {
  goal: SwarmGoal;
  /** Member name to what that member owns. */
  tasks: Record<string, string>;
  threads: Array<{ id: string; title: string }>;
}

export interface SwarmBoardView {
  id: string;
  title: string;
  head: number;
  members: SwarmMemberView[];
  posts: SwarmBoardPost[];
  edges: SwarmEdgeView[];
  channels: SwarmChannelView[];
  plan: SwarmPlanView | null;
  updatedAt: string;
}
