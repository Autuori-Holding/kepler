import { describe, expect, it } from 'vitest';
import { readTeamSwarm, type TeamSwarmResponse } from './teamSwarm';

const answer = (state: unknown): TeamSwarmResponse => ({ configured: true, ok: true, state });

const board = {
  progetto: 'demo',
  barra: {
    operai: { alLavoro: 1, fermi: 2, bloccati: 1 },
    compiti: { aperto: 2, preso: 1, fatto: 9 },
    cancello: { stato: 'verde', nome: 'tsc', ultimaRiga: 'ok' },
  },
  operai: {
    voci: [
      { nome: 'idle-one', stato: 'idle', statoDaMinuti: 5 },
      { nome: 'blocked-one', stato: 'idle', statoDaMinuti: 9, bloccato: true, voto: { valore: 3.5 } },
      {
        nome: 'worker',
        stato: 'working',
        statoDaMinuti: 2,
        cosaFa: '  writing   the\nparser ',
        pr: { numero: 41, bozza: true },
        compito: { titolo: 'Parse orders' },
        voto: { valore: 99 },
      },
      { stato: 'working' },
    ],
  },
  voti: [{ nome: 'idle-one', valore: 7 }],
  compiti: [
    { id: 't1', titolo: 'Open task', stato: 'aperto' },
    { id: 't2', titolo: 'Done task', stato: 'fatto' },
  ],
  allerte: [{ livello: 'rosso', agente: 'blocked-one', motivo: 'no progress' }, { motivo: '' }],
  messaggi: [
    { id: 1, da: 'a', a: 'b', testo: 'old', tipo: 'avviso' },
    { id: 2, da: 'b', a: 'a', testo: 'please answer', tipo: 'domanda', richiedeRisposta: true, letto: false },
  ],
};

describe('readTeamSwarm', () => {
  it('shows nothing when TeamSwarm is not set up, failed or answered with nothing', () => {
    expect(readTeamSwarm(null)).toBeNull();
    expect(readTeamSwarm({ configured: false, ok: false })).toBeNull();
    expect(readTeamSwarm({ configured: true, ok: false, error: 'TeamSwarm did not answer in time.' })).toBeNull();
    expect(readTeamSwarm(answer({}))).toBeNull();
    expect(readTeamSwarm(answer([1, 2]))).toBeNull();
  });

  it('reads the headline numbers and the gate', () => {
    const view = readTeamSwarm(answer(board))!;
    expect(view.project).toBe('demo');
    expect(view.counts).toEqual({ working: 1, idle: 2, blocked: 1, tasksOpen: 3 });
    expect(view.gate).toEqual({ state: 'verde', name: 'tsc', lastLine: 'ok' });
  });

  it('lists agents working first, then blocked, then the rest, skipping nameless ones', () => {
    const view = readTeamSwarm(answer(board))!;
    expect(view.agents.map((agent) => agent.name)).toEqual(['worker', 'blocked-one', 'idle-one']);
    const worker = view.agents[0]!;
    expect(worker).toMatchObject({ state: 'working', prNumber: 41, prDraft: true, task: 'Parse orders' });
    expect(worker.doing).toBe('writing the parser');
  });

  it('clamps the score and takes a vote that sits beside the agent', () => {
    const [worker, blocked, idle] = readTeamSwarm(answer(board))!.agents;
    expect(worker!.score).toBe(10);
    expect(blocked!.score).toBe(3.5);
    expect(idle!.score).toBe(7);
  });

  it('keeps open tasks, real alerts and the latest messages newest first', () => {
    const view = readTeamSwarm(answer(board))!;
    expect(view.tasks).toEqual([{ id: 't1', title: 'Open task', state: 'aperto' }]);
    expect(view.alerts).toEqual([{ level: 'red', text: 'blocked-one: no progress' }]);
    expect(view.messages.map((message) => message.text)).toEqual(['please answer', 'old']);
    expect(view.messages[0]).toMatchObject({ needsReply: true, read: false, from: 'b', to: 'a' });
  });

  it('cuts long text and survives wrong types', () => {
    const view = readTeamSwarm(
      answer({ operai: { voci: [{ nome: 'x'.repeat(200), cosaFa: 'y'.repeat(500), statoDaMinuti: 'soon' }, 7, null] }, compiti: 'nope', allerte: {} }),
    )!;
    expect(view.agents).toHaveLength(1);
    expect(view.agents[0]!.name.length).toBeLessThanOrEqual(40);
    expect(view.agents[0]!.doing.length).toBeLessThanOrEqual(110);
    expect(view.agents[0]!.minutes).toBe(0);
    expect(view.tasks).toEqual([]);
    expect(view.alerts).toEqual([]);
  });
});
