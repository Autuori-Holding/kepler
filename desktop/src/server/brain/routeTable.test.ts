import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type EnginesState,
  type RouteTable,
  annotateStepRoutes,
  chooseRoute,
  claudeModelFor,
  engineIsStopped,
  enginesStatePath,
  loadEnginesState,
  loadRouteTable,
  routeTablePath,
  stepKind,
  stepLevel,
} from './routeTable';

const step = (verticalId: string, level: 'facile' | 'medio' | 'difficile' = 'medio') => ({
  verticalId,
  title: 'step',
  kind: stepKind(verticalId),
  level,
});

const table: RouteTable = {
  creato: '2026-12-06',
  rotte: {
    'codice:medio:breve': [
      { agente: 'opencode', modello: 'opencode/big-pickle', punti: 90, secondi: 40 },
      { agente: 'claude', modello: 'sonnet', punti: 85, secondi: 60 },
    ],
    'codice-ts:medio:breve': [{ agente: 'opencode', modello: 'opencode/grok-code', punti: 80, secondi: 30 }],
    'revisione:difficile:lunga': [
      { agente: 'opencode', modello: 'opencode/big-pickle' },
      { agente: 'claude', modello: 'opus' },
    ],
  },
};

describe('route table files', () => {
  it('reads paths from the environment and falls back to the owner cache', () => {
    expect(routeTablePath({ KEPLER_ROUTE_TABLE: '/x/t.json' }, '/h')).toBe('/x/t.json');
    expect(routeTablePath({}, '/h')).toBe('/h/.cache/er0s-porta/instradamento.json');
    expect(enginesStatePath({}, '/h')).toBe('/h/.cache/er0s-porta/motori.json');
  });

  it('validates the format with Zod and returns null for a missing or invalid file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kepler-routes-'));
    const good = join(dir, 'good.json');
    const bad = join(dir, 'bad.json');
    writeFileSync(good, JSON.stringify(table));
    writeFileSync(bad, JSON.stringify({ rotte: { 'codice:medio:breve': [{ agente: 1 }] } }));
    expect(loadRouteTable(good)?.rotte['codice:medio:breve']).toHaveLength(2);
    expect(loadRouteTable(bad)).toBeNull();
    expect(loadRouteTable(join(dir, 'missing.json'))).toBeNull();
    writeFileSync(join(dir, 'e.json'), JSON.stringify({ motori: { 'OpenCode [opencode/big-pickle]': 'FERMO' } }));
    expect(loadEnginesState(join(dir, 'e.json'))?.motori['OpenCode [opencode/big-pickle]']).toBe('FERMO');
  });
});

describe('chooseRoute', () => {
  it('returns null without a table, so dispatch keeps today\'s choice', () => {
    expect(chooseRoute(step('v02-backend'), null, null)).toBeNull();
  });

  it('picks the first route, falling back from the specific kind to the generic one', () => {
    const r = chooseRoute(step('v05-devops'), table, null)!;
    expect(r.agent).toBe('opencode');
    expect(r.model).toBe('opencode/big-pickle');
    expect(r.routeKey).toBe('codice:medio:breve');
    expect(r.note).toBe('model opencode/big-pickle chosen by route codice:medio:breve');
  });

  it('prefers the specific kind when the table has it', () => {
    expect(chooseRoute(step('v03-frontend'), table, null)!.routeKey).toBe('codice-ts:medio:breve');
  });

  it('skips a stopped provider and takes the next one', () => {
    const engines: EnginesState = { motori: { 'OpenCode [opencode/big-pickle]': 'FERMO' } };
    const r = chooseRoute(step('v05-devops'), table, engines)!;
    expect(r.agent).toBe('claude-code');
    expect(r.model).toBe('sonnet');
    expect(r.skipped).toEqual(['opencode opencode/big-pickle']);
    expect(r.note).toContain('saltati i fornitori fermi');
  });

  it('treats IN PAUSA like stopped and libero as free', () => {
    expect(engineIsStopped('opencode', 'opencode/big-pickle', { motori: { 'X [opencode/big-pickle]': 'IN PAUSA' } })).toBe(true);
    expect(engineIsStopped('opencode', 'opencode/big-pickle', { motori: { 'X [opencode/big-pickle]': 'libero' } })).toBe(false);
    expect(engineIsStopped('claude', 'sonnet', { motori: { Claude: 'FERMO' } })).toBe(true);
  });

  it('never runs OpenCode on review or heavy verticals, which need the Claude command guard', () => {
    const review = chooseRoute(step('v09-code-review', 'difficile'), table, null)!;
    expect(review.agent).toBe('claude-code');
    expect(review.model).toBe('opus');
    expect(chooseRoute(step('v02-backend'), { rotte: { 'codice-rust:medio:lunga': [{ agente: 'opencode', modello: 'm' }] } }, null)).toBeNull();
  });

  it('never returns a Fable model and rejects unsafe OpenCode model names', () => {
    const t: RouteTable = {
      rotte: {
        'codice:medio:breve': [
          { agente: 'opencode', modello: 'fable-5' },
          { agente: 'claude', modello: 'claude-fable-5-2' },
          { agente: 'opencode', modello: 'x; rm -rf /' },
        ],
      },
    };
    expect(chooseRoute(step('v05-devops'), t, null)).toBeNull();
  });

  it('chooses the Claude family by difficulty: Opus, Sonnet, Haiku', () => {
    expect(claudeModelFor('codice', 'difficile')).toBe('opus');
    expect(claudeModelFor('revisione', 'medio')).toBe('opus');
    expect(claudeModelFor('codice', 'medio')).toBe('sonnet');
    expect(claudeModelFor('testi', 'facile')).toBe('haiku');
  });
});

describe('annotateStepRoutes', () => {
  it('sets kind, level and route on each step', () => {
    const steps = [
      { id: 'a', order: 1, title: 't', verticalId: 'v11-documentation', dependsOnStepIds: [], status: 'pending', evidence: [] },
      { id: 'b', order: 2, title: 't', verticalId: 'v09-code-review', dependsOnStepIds: [], status: 'pending', evidence: [] },
    ] as never[];
    annotateStepRoutes(steps, 'low', table, null);
    expect(steps[0]).toMatchObject({ kind: 'testi', level: 'facile', route: undefined });
    expect(steps[1]).toMatchObject({ kind: 'revisione', level: 'difficile', route: { agent: 'claude-code', model: 'opus' } });
    expect(stepLevel('v02-backend', 'critical')).toBe('difficile');
  });
});
