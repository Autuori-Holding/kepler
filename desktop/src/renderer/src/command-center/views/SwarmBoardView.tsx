/**
 * The Swarm panel: what a swarm did, read from the board it wrote.
 *
 * Five tabs, like the pane the origin ships: Overview (the coordinator's plan, no model cost),
 * Board (the feed), Members (who is waiting, who is working), Graph (who named whom) and Raw (the
 * files themselves). It polls, because a swarm changes while it runs.
 */

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { RefreshCw, Users } from 'lucide-react';

import type {
  SwarmBoardPost,
  SwarmBoardSummary,
  SwarmBoardView,
  SwarmMemberState,
  SwarmPlanView,
} from '../../../../shared/swarmBoard';
import { api } from '../apiClient';
import './swarmBoard.css';

type SwarmTab = 'overview' | 'board' | 'members' | 'graph' | 'raw';

const TABS: Array<{ id: SwarmTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'board', label: 'Board' },
  { id: 'members', label: 'Members' },
  { id: 'graph', label: 'Graph' },
  { id: 'raw', label: 'Raw' },
];

const POLL_MS = 3000;

function stateLabel(state: SwarmMemberState): string {
  if (state === 'killed') return 'killed';
  if (state === 'waiting') return 'waiting';
  return 'working';
}

function counts(board: SwarmBoardView): { working: number; waiting: number; killed: number } {
  const out = { working: 0, waiting: 0, killed: 0 };
  for (const member of board.members) {
    if (member.state === 'working') out.working += 1;
    else if (member.state === 'waiting') out.waiting += 1;
    else out.killed += 1;
  }
  return out;
}

function screenshots(posts: SwarmBoardPost[]): Array<{ path: string; note: string; agent: string; seq: number }> {
  const found: Array<{ path: string; note: string; agent: string; seq: number }> = [];
  for (const post of posts) {
    const match = /Screenshot:\s*(\S+)\s*\|\s*([^\n]+)/i.exec(post.text);
    if (match) found.push({ path: match[1], note: match[2].trim(), agent: post.agent, seq: post.seq });
  }
  return found;
}

export function SwarmBoardView(): ReactElement {
  const [boards, setBoards] = useState<SwarmBoardSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [board, setBoard] = useState<SwarmBoardView | null>(null);
  const [tab, setTab] = useState<SwarmTab>('overview');
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  const loadList = async (keep?: string | null) => {
    try {
      const { boards: list } = await api.listSwarmBoards();
      setBoards(list);
      setError(null);
      setSelected((current) => {
        if (keep ?? current) return keep ?? current;
        return list[0]?.id ?? null;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Cannot read the swarm root');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadList();
    const timer = window.setInterval(() => void loadList(selectedRef.current), 10_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!selected) {
      setBoard(null);
      return;
    }
    let live = true;
    const load = async () => {
      try {
        const { board: next } = await api.swarmBoard(selected);
        if (live) {
          setBoard(next);
          setError(null);
        }
      } catch (cause) {
        if (live) {
          setBoard(null);
          setError(cause instanceof Error ? cause.message : 'Cannot read this board');
        }
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [selected]);

  const totals = board ? counts(board) : null;
  const visiblePosts = useMemo(() => {
    if (!board) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return board.posts;
    return board.posts.filter(
      (post) =>
        post.text.toLowerCase().includes(needle) ||
        post.agent.toLowerCase().includes(needle) ||
        post.mentions.some((name) => name.toLowerCase().includes(needle)),
    );
  }, [board, query]);

  return (
    <div className="kp-swarm">
      <header className="kp-swarm-head">
        <div className="kp-swarm-title">
          <Users size={18} aria-hidden />
          <h2>Swarm</h2>
          {board && <span className="kp-swarm-board-title">{board.title}</span>}
        </div>
        <div className="kp-swarm-head-side">
          {totals && (
            <span className="kp-swarm-counts" aria-label="Member states">
              <span className="kp-swarm-live" /> {totals.working} working · {totals.waiting} waiting ·{' '}
              {totals.killed} killed
            </span>
          )}
          <button
            type="button"
            className="cc-btn cc-btn-sm"
            onClick={() => void loadList(selectedRef.current)}
            aria-label="Refresh the board list"
          >
            <RefreshCw size={14} aria-hidden /> Refresh
          </button>
        </div>
      </header>

      <div className="kp-swarm-body">
        <nav className="kp-swarm-boards" aria-label="Swarms">
          {boards.length === 0 && !loading && (
            <p className="kp-swarm-empty">
              No swarm has run yet. A run writes its board to <code>~/.kepler/swarms</code>; set{' '}
              <code>KEPLER_SWARM_ROOT</code> to read another directory.
            </p>
          )}
          {boards.map((item) => (
            <button
              key={item.id}
              type="button"
              className="kp-swarm-board-item"
              aria-current={item.id === selected ? 'true' : undefined}
              onClick={() => setSelected(item.id)}
            >
              <span className="kp-swarm-board-name">{item.title}</span>
              <span className="kp-swarm-board-meta">
                #{item.head} · {item.members} members · {new Date(item.updatedAt).toLocaleString()}
              </span>
            </button>
          ))}
        </nav>

        <section className="kp-swarm-main">
          {error && (
            <div className="kp-swarm-error" role="alert">
              {error}
            </div>
          )}
          {!board && !error && (
            <p className="kp-swarm-empty">
              {loading ? 'Reading the boards…' : 'Choose a swarm on the left.'}
            </p>
          )}
          {board && (
            <>
              <div className="kp-swarm-tabs" role="tablist" aria-label="Swarm views">
                {TABS.map((entry) => (
                  <button
                    key={entry.id}
                    type="button"
                    role="tab"
                    aria-selected={tab === entry.id}
                    className="kp-swarm-tab"
                    onClick={() => setTab(entry.id)}
                  >
                    {entry.label}
                    {entry.id === 'board' && <span className="kp-swarm-tab-count">{board.posts.length}</span>}
                    {entry.id === 'members' && (
                      <span className="kp-swarm-tab-count">{board.members.length}</span>
                    )}
                  </button>
                ))}
              </div>

              {tab === 'overview' && <Overview board={board} onOpenBoard={() => setTab('board')} />}

              {tab === 'board' && (
                <div className="kp-swarm-board-tab">
                  <input
                    type="search"
                    className="kp-swarm-search"
                    placeholder="Search the board: text, member, mention"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    aria-label="Search the board"
                  />
                  {visiblePosts.length === 0 ? (
                    <p className="kp-swarm-empty">Nothing on the board matches.</p>
                  ) : (
                    <ol className="kp-swarm-feed">
                      {visiblePosts.map((post) => (
                        <li key={post.seq} className="kp-swarm-post">
                          <div className="kp-swarm-post-head">
                            <span className="kp-swarm-post-agent">{post.agent}</span>
                            <span className="kp-swarm-post-seq">#{post.seq}</span>
                            {post.channel !== 'main' && (
                              <span className="kp-swarm-chip">#{post.channel}</span>
                            )}
                            {post.kind === 'brief' && <span className="kp-swarm-chip">brief</span>}
                            <time className="kp-swarm-post-time">{post.time}</time>
                          </div>
                          <p className="kp-swarm-post-text">{post.text}</p>
                          {(post.mentions.length > 0 || post.mentionsAll) && (
                            <p className="kp-swarm-post-mentions">
                              → {post.mentionsAll ? '@all' : ''}
                              {post.mentionsAll && post.mentions.length > 0 ? ' ' : ''}
                              {post.mentions.map((name) => `@${name}`).join(' ')}
                            </p>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}

              {tab === 'members' && (
                <table className="cc-table kp-swarm-members">
                  <thead>
                    <tr>
                      <th>Member</th>
                      <th>Role</th>
                      <th>State</th>
                      <th>Unread</th>
                      <th>Model</th>
                      <th>Channels</th>
                    </tr>
                  </thead>
                  <tbody>
                    {board.members.map((member) => (
                      <tr key={member.name}>
                        <td data-label="Member">
                          <code>{member.name}</code>
                        </td>
                        <td data-label="Role">{member.role}</td>
                        <td data-label="State">
                          <span className={`kp-swarm-state kp-swarm-state-${member.state}`}>
                            {stateLabel(member.state)}
                          </span>
                          {member.wakeMode && member.state !== 'killed' && (
                            <span className="kp-swarm-wake">wake: {member.wakeMode}</span>
                          )}
                        </td>
                        <td data-label="Unread">{member.unread}</td>
                        <td data-label="Model">{member.model ?? '—'}</td>
                        <td data-label="Channels">{member.channels.join(', ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              {tab === 'graph' && <Graph board={board} />}

              {tab === 'raw' && (
                <pre className="kp-swarm-raw">
                  {JSON.stringify(
                    {
                      title: board.title,
                      head: board.head,
                      members: board.members,
                      posts: board.posts,
                      channels: board.channels,
                      plan: board.plan,
                    },
                    null,
                    2,
                  )}
                </pre>
              )}
            </>
          )}
        </section>
      </div>
      <p className="kp-swarm-foot">
        Read from <code>board.jsonl</code>, <code>members.json</code> and <code>plan.json</code>. Polled
        every {POLL_MS / 1000} seconds.
      </p>
    </div>
  );
}

function Overview({ board, onOpenBoard }: { board: SwarmBoardView; onOpenBoard: () => void }): ReactElement {
  const plan: SwarmPlanView | null = board.plan;
  const shots = screenshots(board.posts);
  const tasks = useMemo(() => Object.entries(plan?.tasks ?? {}), [plan]);
  if (!plan && shots.length === 0) {
    return (
      <p className="kp-swarm-empty">
        No plan yet. The coordinator writes <code>plan.json</code> when it splits the work; a worker
        flags a screenshot with <code>Screenshot: path | what changed</code> in a post.
      </p>
    );
  }
  return (
    <div className="kp-swarm-overview">
      {plan && (
        <article className="kp-swarm-goal">
          <h3>{plan.goal.title || board.title}</h3>
          {plan.goal.line && <p>{plan.goal.line}</p>}
        </article>
      )}
      {tasks.length > 0 && (
        <article className="kp-swarm-card">
          <h4>Work</h4>
          <ul className="kp-swarm-tasks">
            {tasks.map(([name, text]) => {
              const member = board.members.find((entry) => entry.name === name);
              return (
                <li key={name}>
                  <span className="kp-swarm-task-name">{name}</span>
                  <span className={`kp-swarm-state kp-swarm-state-${member?.state ?? 'working'}`}>
                    {member ? stateLabel(member.state) : 'unknown'}
                  </span>
                  <p>{text}</p>
                </li>
              );
            })}
          </ul>
        </article>
      )}
      <article className="kp-swarm-card">
        <h4>Screenshots</h4>
        {shots.length === 0 ? (
          <p className="kp-swarm-empty">A worker flags one in its post when the result is visible.</p>
        ) : (
          <ul className="kp-swarm-shots">
            {shots.map((shot) => (
              <li key={`${shot.seq}-${shot.path}`}>
                <code>{shot.path}</code>
                <span>{shot.note}</span>
                <span className="kp-swarm-shot-by">{shot.agent}</span>
              </li>
            ))}
          </ul>
        )}
        <button type="button" className="cc-btn cc-btn-sm" onClick={onOpenBoard}>
          Read the board
        </button>
      </article>
    </div>
  );
}

function Graph({ board }: { board: SwarmBoardView }): ReactElement {
  const width = 620;
  const height = 380;
  const radius = Math.min(width, height) / 2 - 54;
  const centre = { x: width / 2, y: height / 2 };
  const positions = new Map<string, { x: number; y: number }>();
  board.members.forEach((member, index) => {
    const angle = (2 * Math.PI * index) / Math.max(1, board.members.length) - Math.PI / 2;
    positions.set(member.name, {
      x: centre.x + radius * Math.cos(angle),
      y: centre.y + radius * Math.sin(angle),
    });
  });
  const max = Math.max(1, ...board.edges.map((edge) => edge.count));
  if (board.edges.length === 0) {
    return <p className="kp-swarm-empty">Nobody has named anybody yet. A mention draws a line.</p>;
  }
  return (
    <svg className="kp-swarm-graph" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Who named whom">
      <defs>
        <marker id="kp-swarm-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0L8,4L0,8z" className="kp-swarm-arrowhead" />
        </marker>
      </defs>
      {board.edges.map((edge) => {
        const from = positions.get(edge.from);
        const to = positions.get(edge.to);
        if (!from || !to) return null;
        const weight = 1 + (4 * edge.count) / max;
        return (
          <line
            key={`${edge.from}-${edge.to}`}
            x1={from.x}
            y1={from.y}
            x2={to.x}
            y2={to.y}
            className={edge.direct ? 'kp-swarm-edge' : 'kp-swarm-edge kp-swarm-edge-all'}
            strokeWidth={weight}
            markerEnd="url(#kp-swarm-arrow)"
          >
            <title>
              {edge.from} → {edge.to}: {edge.count} {edge.count === 1 ? 'post' : 'posts'}
              {edge.direct ? ', direct' : ''}
              {edge.viaAll ? ', via @all' : ''}
            </title>
          </line>
        );
      })}
      {board.members.map((member) => {
        const point = positions.get(member.name);
        if (!point) return null;
        return (
          <g key={member.name} className="kp-swarm-node">
            <circle cx={point.x} cy={point.y} r={16} className={`kp-swarm-node-${member.state}`} />
            <text x={point.x} y={point.y + 32} textAnchor="middle" className="kp-swarm-node-label">
              {member.name}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
