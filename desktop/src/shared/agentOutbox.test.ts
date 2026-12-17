// Ask Kepler's durable sends and Stops: kept on the device
// until the server has them, sent once after a reconnect or a relaunch, and Stop holds where you pressed it.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from './agentClient';

type Outbox = typeof import('./agentOutbox');
type Client = typeof import('./agentClient');

/** A device's disk, which outlives the app. */
const diskOf = () => {
  const files = new Map<string, string>();
  return { files, store: { read: (id: string) => files.get(id) ?? null, write: (id: string, json: string) => void files.set(id, json) } };
};

/** A fresh copy of the app's modules, as after a quit or a crash and a relaunch, keeping the outbox on `disk`. */
async function launch(disk: ReturnType<typeof diskOf>['store']): Promise<Outbox & Pick<Client, 'getAgentChat' | 'setAgentChat'>> {
  vi.resetModules();
  const m = await import('./agentOutbox');
  const c = await import('./agentClient');
  m.keepAgentSends(disk);
  return { ...m, getAgentChat: c.getAgentChat, setAgentChat: c.setAgentChat };
}

type Call = { name: string; args: Record<string, unknown> };
/** The agent's Convex connection, which the test takes down and brings back; mutations answer from `answer`. */
function connOf(up: boolean, answer: (call: Call) => unknown = () => ({ chatId: 'chat1', messageId: 'r1' })) {
  let on = up;
  const listeners = new Set<() => void>(), calls: Call[] = [];
  const client = {
    connectionState: () => ({ isWebSocketConnected: on }),
    subscribeToConnectionState: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    mutation: async (ref: unknown, args: Record<string, unknown>) => {
      const name = String((ref as Record<symbol, unknown>)[Symbol.for('functionName')]);
      const call = { name, args };
      calls.push(call);
      const r = answer(call);
      if (r instanceof Error) throw r;
      return r;
    },
  };
  return {
    conn: { client: client as never },
    calls,
    set(next: boolean) {
      on = next;
      listeners.forEach((l) => l());
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const msg = (m: Partial<Omit<AgentMessage, '_id'>> & { _id: string; role: AgentMessage['role'] }): AgentMessage => ({ _creationTime: 0, chatId: 'chat1', text: '', status: 'done', steps: [], cards: [], createdAt: 1000, ...m }) as AgentMessage;

afterEach(() => vi.useRealTimers());

describe('Ask Kepler outbox', () => {
  it('keeps a question asked offline through a crash and sends it once, under its requestId, when the connection is back', async () => {
    const disk = diskOf();
    let app = await launch(disk.store);
    const off = connOf(false);
    app.queueAgentSend(off.conn, { id: 'q1', chat: null, text: '  What is due today?  ', context: null });
    await flush();
    expect(off.calls).toHaveLength(0);
    expect(app.sendsIn(app.agentOutbox(), null, undefined)).toEqual([expect.objectContaining({ id: 'q1', text: 'What is due today?' })]);
    expect(disk.files.get('agent.sends')).toContain('What is due today?');

    app = await launch(disk.store);
    const link = connOf(false);
    app.resumeAgentOutbox(link.conn);
    await flush();
    expect(app.sendsIn(app.agentOutbox(), null, undefined).map((s) => s.text)).toEqual(['What is due today?']);
    expect(link.calls).toHaveLength(0);
    link.set(true);
    await flush();
    expect(link.calls).toEqual([{ name: 'agent:send', args: expect.objectContaining({ text: 'What is due today?', requestId: 'q1' }) }]);
    expect(app.getAgentChat()).toBe('chat1');
    const sent = app.sendsIn(app.agentOutbox(), 'chat1', []);
    expect(sent).toEqual([expect.objectContaining({ id: 'q1', sent: expect.objectContaining({ chat: 'chat1' }) })]);
    const shown = [msg({ _id: 'u1', role: 'user', text: 'What is due today?', requestId: 'q1' }), msg({ _id: 'r1', role: 'assistant', status: 'working' })];
    expect(app.sendsIn(app.agentOutbox(), 'chat1', shown)).toEqual([]);
    app.settleAgentSends('chat1', shown);
    expect(app.agentOutbox()).toEqual([]);
    link.set(false);
    link.set(true);
    await flush();
    expect(link.calls).toHaveLength(1);
  });

  it('sends a question again after a crash mid-send under the same requestId, so the server can answer with the turn it made', async () => {
    const disk = diskOf();
    let app = await launch(disk.store);
    const hung = connOf(true, () => new Promise(() => undefined));
    app.queueAgentSend(hung.conn, { id: 'q2', chat: 'chat1', text: 'Plan my week', context: null });
    await flush();
    expect(hung.calls).toHaveLength(1);
    app = await launch(disk.store);
    const back = connOf(true);
    app.resumeAgentOutbox(back.conn);
    await flush();
    expect(back.calls.map((c) => c.args.requestId)).toEqual(['q2']);
    expect(app.getAgentChat()).toBe('chat1');
  });

  it('a question the server refuses stays with Retry and Remove, and goes once more only on Retry', async () => {
    const app = await launch(diskOf().store);
    let refuse = true;
    const link = connOf(true, () => (refuse ? new Error('Kepler Agent is still answering') : { chatId: 'chat1', messageId: 'r9' }));
    app.queueAgentSend(link.conn, { id: 'q3', chat: 'chat1', text: 'Again', context: null });
    await flush();
    expect(app.sendsIn(app.agentOutbox(), 'chat1', [])).toEqual([expect.objectContaining({ failed: 'Kepler Agent is still answering' })]);
    app.resumeAgentOutbox(link.conn);
    await flush();
    expect(link.calls).toHaveLength(1);
    refuse = false;
    app.retryAgentSend(link.conn, 'q3');
    await flush();
    expect(link.calls).toHaveLength(2);
    expect(app.sendsIn(app.agentOutbox(), 'chat1', [])[0]).toMatchObject({ failed: undefined, sent: expect.anything() });
    app.queueAgentSend(link.conn, { id: 'q4', chat: 'chat1', text: 'Drop me', context: null });
    expect(app.removeAgentSend('q4')).toMatchObject({ text: 'Drop me' });
    expect(app.agentOutbox().some((x) => x.id === 'q4')).toBe(false);
  });

  it('a Stop pressed offline shows the reply stopped where you saw it, survives a crash, and lands before the next question', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(5000);
    const disk = diskOf();
    let app = await launch(disk.store);
    const off = connOf(false);
    const working = msg({ _id: 'r1', role: 'assistant', status: 'working', steps: ['Found YJ-1'], createdAt: 1000 });
    app.queueAgentStop(off.conn, 'chat1', working);
    app.queueAgentStop(off.conn, 'chat1', working);
    app.queueAgentSend(off.conn, { id: 'q5', chat: 'chat1', text: 'Something else', context: null });
    const finished = msg({ ...working, status: 'done', text: 'Moved it.', steps: ['Found YJ-1', 'Read YJ-1'], cards: [{ id: 'c1' } as never], choices: ['Undo'], doneAt: 9000 });
    for (const m of [working, finished]) {
      expect(app.withStops([m], app.agentOutbox())![0]).toMatchObject({ status: 'done', stopped: true, doneAt: 5000, steps: ['Found YJ-1'], cards: [] });
    }
    expect(app.withStops([finished], app.agentOutbox())![0]).toMatchObject({ text: '', choices: undefined });
    expect(app.stopping(app.agentOutbox(), 'r1')).toBe(true);

    app = await launch(disk.store);
    const link = connOf(false);
    app.resumeAgentOutbox(link.conn);
    link.set(true);
    await flush();
    await flush();
    expect(link.calls.map((c) => c.name)).toEqual(['agent:stop', 'agent:send']);
    expect(link.calls[0]!.args).toMatchObject({ chatId: 'chat1', messageId: 'r1', seen: { steps: 1, cards: 0, at: 5000 } });
    expect(app.stopping(app.agentOutbox(), 'r1')).toBe(false);
  });
});
