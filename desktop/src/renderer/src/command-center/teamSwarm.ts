// TeamSwarm's noticeboard as the panel reads it.
//
// The server hands on what `teamswarm --stato-json` prints. That is another tool's output, so every
// field is checked, cut to a length and given a default: a missing or odd value shows as nothing,
// never as a crash or a page of text.

export interface TeamSwarmResponse {
  configured: boolean;
  ok: boolean;
  error?: string | null;
  fetched_at?: string | null;
  state?: unknown;
}

export type TeamSwarmAgentState = 'working' | 'idle' | 'finished';

export interface TeamSwarmAgent {
  name: string;
  state: TeamSwarmAgentState;
  minutes: number;
  doing: string;
  task: string;
  prNumber: number;
  prDraft: boolean;
  blocked: boolean;
  waiting: boolean;
  /** 0 to 10, or null while the vote is pending. */
  score: number | null;
}

export interface TeamSwarmTask {
  id: string;
  title: string;
  state: string;
}

export interface TeamSwarmAlert {
  level: 'red' | 'yellow';
  text: string;
}

export interface TeamSwarmMessage {
  id: number;
  from: string;
  to: string;
  text: string;
  kind: string;
  needsReply: boolean;
  read: boolean;
}

export interface TeamSwarmView {
  project: string;
  gate: { state: string; name: string; lastLine: string } | null;
  counts: { working: number; idle: number; blocked: number; tasksOpen: number };
  agents: TeamSwarmAgent[];
  tasks: TeamSwarmTask[];
  alerts: TeamSwarmAlert[];
  messages: TeamSwarmMessage[];
}

const MAX_AGENTS = 24;
const MAX_TASKS = 8;
const MAX_ALERTS = 6;
const MAX_MESSAGES = 6;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const flat = String(value).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function whole(value: unknown, max = 100_000): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.trunc(n), max) : 0;
}

function agentState(value: unknown): TeamSwarmAgentState {
  return value === 'working' ? 'working' : value === 'finito' ? 'finished' : 'idle';
}

function agentScore(vote: Record<string, unknown>): number | null {
  const raw = vote.valore;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : null;
}

/** What the panel needs from one answer of `GET /api/v1/teamswarm/state`, or null when there is none. */
export function readTeamSwarm(response: TeamSwarmResponse | null | undefined): TeamSwarmView | null {
  if (!response?.ok) return null;
  const root = object(response.state);
  if (Object.keys(root).length === 0) return null;

  const bar = object(root.barra);
  const workers = object(bar.operai);
  const tasks = object(bar.compiti);
  const gate = object(bar.cancello);

  const votes = new Map<string, Record<string, unknown>>();
  for (const entry of list(root.voti)) {
    const vote = object(entry);
    for (const key of [vote.nome, vote.address]) if (typeof key === 'string' && key) votes.set(key, vote);
  }

  const agents: TeamSwarmAgent[] = [];
  for (const entry of list(object(root.operai).voci)) {
    if (agents.length >= MAX_AGENTS) break;
    const item = object(entry);
    const name = text(item.nome, 40);
    if (!name) continue;
    const pr = object(item.pr);
    const task = object(item.compito);
    const vote = object(item.voto ?? votes.get(name) ?? votes.get(String(item.address ?? '')));
    agents.push({
      name,
      state: agentState(item.stato),
      minutes: whole(item.statoDaMinuti),
      doing: text(item.cosaFa, 110),
      task: text(task.titolo ?? task.id, 70),
      prNumber: whole(pr.numero, 1_000_000),
      prDraft: pr.bozza === true,
      blocked: item.bloccato === true,
      waiting: item.attesa === true,
      score: agentScore(vote),
    });
  }
  // Working first, then blocked, then the rest by most recent activity.
  const rank = (agent: TeamSwarmAgent): number => (agent.state === 'working' ? 0 : agent.blocked ? 1 : 2);
  agents.sort((a, b) => rank(a) - rank(b) || a.minutes - b.minutes);

  const openTasks: TeamSwarmTask[] = [];
  for (const entry of list(root.compiti)) {
    const item = object(entry);
    const state = text(item.stato, 12);
    if (state === 'fatto') continue;
    const title = text(item.titolo, 70);
    if (!title) continue;
    openTasks.push({ id: text(item.id, 16), title, state });
  }

  const alerts: TeamSwarmAlert[] = [];
  for (const entry of list(root.allerte)) {
    if (alerts.length >= MAX_ALERTS) break;
    const item = object(entry);
    const reason = text(item.motivo, 90);
    if (!reason) continue;
    const who = text(item.agente, 24);
    alerts.push({ level: item.livello === 'rosso' ? 'red' : 'yellow', text: who ? `${who}: ${reason}` : reason });
  }

  const messages: TeamSwarmMessage[] = [];
  for (const entry of list(root.messaggi).slice(-MAX_MESSAGES).reverse()) {
    const item = object(entry);
    const body = text(item.testo, 160);
    if (!body) continue;
    messages.push({
      id: whole(item.id),
      from: text(item.da, 24),
      to: text(item.a, 24),
      text: body,
      kind: text(item.tipo, 16),
      needsReply: item.richiedeRisposta === true,
      read: item.letto === true,
    });
  }

  const gateState = text(gate.stato, 16);
  return {
    project: text(root.progetto, 60),
    gate: gateState ? { state: gateState, name: text(gate.nome, 40), lastLine: text(gate.ultimaRiga, 120) } : null,
    counts: {
      working: whole(workers.alLavoro, 1000),
      idle: whole(workers.fermi, 1000),
      blocked: whole(workers.bloccati, 1000),
      tasksOpen: whole(tasks.aperto) + whole(tasks.preso),
    },
    agents,
    tasks: openTasks.slice(0, MAX_TASKS),
    alerts,
    messages,
  };
}
