import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildEdges,
  listSwarmBoards,
  mentionsIn,
  parseBoard,
  readSwarmBoard,
  resolveSwarmDir,
  SwarmBoardCorrupt,
  SwarmBoardNotFound,
} from './swarmBoard';

const roots: string[] = [];

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-board-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSwarm(base: string, id: string, files: { board: string; roster?: unknown; plan?: unknown }) {
  const dir = join(base, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'board.jsonl'), files.board);
  if (files.roster) writeFileSync(join(dir, 'members.json'), JSON.stringify(files.roster));
  if (files.plan) writeFileSync(join(dir, 'plan.json'), JSON.stringify(files.plan));
  return dir;
}

const line = (message: Record<string, unknown>) => `${JSON.stringify(message)}\n`;

describe('parseBoard', () => {
  it('ignores a final line cut short and names a broken middle line', () => {
    expect(parseBoard('{"seq":1,"agent":"a"}\n{"seq":2,"ag')).toHaveLength(1);
    expect(() => parseBoard('{"seq":1,"agent":"a"}\nnot json\n{"seq":3,"agent":"b"}\n')).toThrow(
      SwarmBoardCorrupt,
    );
    try {
      parseBoard('{"seq":1}\nnot json\n');
    } catch (error) {
      expect((error as SwarmBoardCorrupt).line).toBe(2);
    }
  });

  it('refuses a line whose seq is not a number', () => {
    expect(() => parseBoard('{"seq":"one","agent":"a"}\n')).toThrow(SwarmBoardCorrupt);
  });
});

describe('mentions', () => {
  const names = ['parser', 'parser-2', 'verifier', 'narrator'];

  it('counts a name only at a word start', () => {
    const plain = ['parser', 'verifier'];
    expect(mentionsIn('@parser take this', plain).direct).toEqual(['parser']);
    expect(mentionsIn('hand it to @parser.', plain).direct).toEqual(['parser']);
    expect(mentionsIn('mail me@parser.example', plain).direct).toEqual([]);
    expect(mentionsIn('@parserx nope', plain).direct).toEqual([]);
  });

  it('addresses a whole numbered group with the prefix', () => {
    expect(mentionsIn('@parser go', names).direct).toEqual(['parser', 'parser-2']);
    expect(mentionsIn('@parser-2 go', names).direct).toEqual(['parser-2']);
  });

  it('reports @all separately and still lists direct names', () => {
    const found = mentionsIn('@all and @verifier', names);
    expect(found.all).toBe(true);
    expect(found.direct).toEqual(['verifier']);
  });

  it('keeps the origin quirk: a path before the @ is not a name character', () => {
    expect(mentionsIn('node_modules/@types/x', ['types', 'verifier']).direct).toEqual(['types']);
  });
});

describe('readSwarmBoard', () => {
  it('reads the roster, the states, the unread count and the plan', () => {
    const base = root();
    writeSwarm(base, 'run-1', {
      board:
        line({ seq: 1, agent: 'coordinator', text: '@parser take the lexer', time: '2026-12-10 09:00:00', kind: 'brief' }) +
        line({ seq: 2, agent: 'parser', text: 'the lexer is done', time: '2026-12-10 09:10:00' }),
      roster: {
        title: 'Fix the lexer',
        members: {
          coordinator: { role: 'coordinator', wake_mode: 'working', last_read_seq: 2 },
          parser: { role: 'worker', wake_mode: 'mentions', last_read_seq: 1 },
        },
      },
      plan: {
        goal: { title: 'Fix the lexer', line: 'Audit, fix, verify.' },
        tasks: { parser: 'Take the lexer' },
        threads: [],
      },
    });

    const board = readSwarmBoard(base, 'run-1');
    expect(board.title).toBe('Fix the lexer');
    expect(board.head).toBe(2);
    expect(board.plan?.goal.line).toBe('Audit, fix, verify.');
    expect(board.plan?.tasks.parser).toBe('Take the lexer');
    const parser = board.members.find((member) => member.name === 'parser');
    expect(parser).toMatchObject({ role: 'worker', state: 'waiting', unread: 1, lastReadSeq: 1 });
    const coordinator = board.members.find((member) => member.name === 'coordinator');
    expect(coordinator).toMatchObject({ state: 'working', unread: 0 });
    expect(board.posts[0].mentions).toEqual(['parser']);
    expect(board.posts[1].channel).toBe('main');
  });

  it('states killed before wake mode, and derives members from posts when the roster is missing', () => {
    const base = root();
    writeSwarm(base, 'run-2', {
      board:
        line({ seq: 1, agent: 'api', text: 'hello', time: '2026-12-10 09:00:00' }) +
        line({ seq: 2, agent: 'coordinator', text: '@api stop', time: '2026-12-10 09:01:00' }),
      roster: { title: '', members: { api: { role: 'worker', killed: true } } },
    });
    const board = readSwarmBoard(base, 'run-2');
    expect(board.members.find((member) => member.name === 'api')?.state).toBe('killed');
    expect(board.members.find((member) => member.name === 'coordinator')?.state).toBe('working');
  });

  it('counts the mention graph and lets @all reach everyone but the sender', () => {
    const base = root();
    writeSwarm(base, 'run-3', {
      board:
        line({ seq: 1, agent: 'coordinator', text: '@all read #1', time: '2026-12-10 09:00:00' }) +
        line({ seq: 2, agent: 'coordinator', text: '@verifier check @parser', time: '2026-12-10 09:01:00' }),
      roster: {
        title: 'Graph',
        members: {
          coordinator: { role: 'coordinator', wake_mode: 'working' },
          parser: { role: 'worker', wake_mode: 'mentions' },
          verifier: { role: 'worker', wake_mode: 'mentions' },
        },
      },
    });
    const board = readSwarmBoard(base, 'run-3');
    const toParser = board.edges.find((edge) => edge.from === 'coordinator' && edge.to === 'parser');
    expect(toParser).toMatchObject({ count: 2, direct: true, viaAll: true });
    const toVerifier = board.edges.find((edge) => edge.from === 'coordinator' && edge.to === 'verifier');
    expect(toVerifier).toMatchObject({ count: 2, direct: true, viaAll: true });
    expect(board.edges.some((edge) => edge.from === edge.to)).toBe(false);
  });

  it('reads channels from control posts and subscriptions', () => {
    const base = root();
    writeSwarm(base, 'run-4', {
      board:
        line({ seq: 1, control: { op: 'create', channel: 'lexer', topic: 'The lexer' } }) +
        line({ seq: 2, agent: 'parser', text: 'in the channel', channel: 'lexer', time: '2026-12-10 09:00:00' }),
      roster: {
        title: 'Channels',
        members: { parser: { role: 'worker', wake_mode: 'mentions', channels: ['main', 'lexer'] } },
      },
    });
    const board = readSwarmBoard(base, 'run-4');
    expect(board.channels.map((channel) => channel.name)).toEqual(['main', 'lexer']);
    expect(board.channels[1]).toMatchObject({ topic: 'The lexer', members: ['parser'] });
    expect(board.posts).toHaveLength(1);
    expect(board.posts[0].channel).toBe('lexer');
  });

  it('refuses a directory outside the root and a board that does not exist', () => {
    const base = root();
    expect(() => resolveSwarmDir(base, '..')).toThrow(SwarmBoardNotFound);
    expect(() => resolveSwarmDir(base, 'a/b')).toThrow(SwarmBoardNotFound);
    expect(() => resolveSwarmDir(base, '')).toThrow(SwarmBoardNotFound);
    expect(() => readSwarmBoard(base, 'missing')).toThrow(SwarmBoardNotFound);
  });

  it('lists boards newest first and skips a directory without a board', () => {
    const base = root();
    writeSwarm(base, 'old', {
      board: line({ seq: 1, agent: 'a', text: 'old', time: '2026-12-10 09:00:00' }),
      roster: { title: 'Old', members: {} },
    });
    writeSwarm(base, 'new', {
      board: line({ seq: 1, agent: 'a', text: 'new', time: '2026-12-10 10:00:00' }),
      roster: { title: 'New', members: { a: { role: 'worker' } } },
    });
    mkdirSync(join(base, 'empty'), { recursive: true });
    const boards = listSwarmBoards(base);
    expect(boards.map((board) => board.id).sort()).toEqual(['new', 'old']);
    expect(boards.find((board) => board.id === 'new')).toMatchObject({ title: 'New', head: 1, members: 1 });
  });
});

describe('buildEdges', () => {
  it('merges a direct name and an @all hit on the same pair', () => {
    const edges = buildEdges(
      [
        { seq: 1, agent: 'a', text: '@b', time: '', channel: 'main', mentions: ['b'], mentionsAll: true },
      ],
      ['a', 'b', 'c'],
    );
    expect(edges.find((edge) => edge.to === 'b')).toMatchObject({ count: 2, direct: true, viaAll: true });
    expect(edges.find((edge) => edge.to === 'c')).toMatchObject({ count: 1, direct: false, viaAll: true });
  });
});
