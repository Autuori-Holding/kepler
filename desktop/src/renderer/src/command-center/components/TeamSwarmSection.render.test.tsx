import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { readTeamSwarm } from '../teamSwarm';
import { TeamSwarmSection } from './TeamSwarmSection';

vi.mock('./AgentFace', () => ({ AgentFace: ({ name }: { name: string }) => <i aria-label={name} /> }));

const view = readTeamSwarm({
  configured: true,
  ok: true,
  state: {
    progetto: 'demo',
    barra: { operai: { alLavoro: 1, fermi: 0, bloccati: 1 }, compiti: { aperto: 1 }, cancello: { stato: 'verde', nome: 'tsc' } },
    operai: {
      voci: [
        { nome: 'worker', stato: 'working', statoDaMinuti: 3, cosaFa: 'writing the parser', pr: { numero: 7, bozza: true } },
        { nome: 'stuck', stato: 'idle', bloccato: true },
      ],
    },
    compiti: [{ id: 't1', titolo: 'Parse orders', stato: 'aperto' }],
    allerte: [{ livello: 'rosso', agente: 'stuck', motivo: 'no progress' }],
    messaggi: [{ id: 1, da: 'worker', a: 'stuck', testo: 'need the schema <b>now</b>', richiedeRisposta: true }],
  },
})!;

describe('TeamSwarmSection', () => {
  const html = renderToStaticMarkup(<TeamSwarmSection view={view} />);

  it('shows the project, the counts and the gate', () => {
    expect(html).toContain('TeamSwarm');
    expect(html).toContain('demo');
    expect(html).toContain('1 working · 0 idle · 1 blocked · 1 open tasks');
    expect(html).toContain('Gate tsc verde');
  });

  it('shows each agent with what it does, its pull request and what blocks it', () => {
    expect(html).toContain('writing the parser · PR #7 (draft)');
    expect(html).toContain('Blocked');
  });

  it('shows alerts, open tasks and the board, and shows another tool\'s text as text', () => {
    expect(html).toContain('stuck: no progress');
    expect(html).toContain('Parse orders');
    expect(html).toContain('needs a reply');
    expect(html).toContain('need the schema &lt;b&gt;now&lt;/b&gt;');
    expect(html).not.toContain('<b>now</b>');
  });
});
