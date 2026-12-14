import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { OrchestrationStep, StepLevel, StepRoute } from '../../shared/commandCenter';
import { verticalIsHeavy, verticalIsReview } from './launchPolicy';

/**
 * KS-1: the routing table written by the model bench ("systemone") and the providers' state.
 * Both are plain JSON files read from configurable paths; a missing or invalid file means "no table",
 * and dispatch keeps today's choice.
 */

const RouteEntrySchema = z.object({
  agente: z.string().min(1).max(80),
  modello: z.string().min(1).max(120),
  punti: z.number().optional(),
  secondi: z.number().optional(),
});

export const RouteTableSchema = z.object({
  creato: z.string().optional(),
  fonti: z.unknown().optional(),
  rotte: z.record(z.string().max(80), z.array(RouteEntrySchema).max(50)),
});

export const EnginesStateSchema = z.object({
  motori: z.record(z.string().max(200), z.string().max(40)),
});

export type RouteTable = z.infer<typeof RouteTableSchema>;
export type EnginesState = z.infer<typeof EnginesStateSchema>;
export type StepDuration = 'breve' | 'lunga';

export function routeTablePath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.KEPLER_ROUTE_TABLE?.trim() || join(home, '.cache', 'er0s-porta', 'instradamento.json');
}

export function enginesStatePath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.KEPLER_ENGINES_STATE?.trim() || join(home, '.cache', 'er0s-porta', 'motori.json');
}

function readJson<T>(path: string, schema: z.ZodType<T>): T | null {
  try {
    if (!existsSync(path)) return null;
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function loadRouteTable(path = routeTablePath()): RouteTable | null {
  return readJson(path, RouteTableSchema);
}

export function loadEnginesState(path = enginesStatePath()): EnginesState | null {
  return readJson(path, EnginesStateSchema);
}

/** Work type per vertical. Types the bench has not measured yet fall back to the generic one (`codice-rust` -> `codice`). */
const KIND_BY_VERTICAL: Readonly<Record<string, string>> = {
  'v01-architecture': 'piano-ceo',
  'v02-backend': 'codice-rust',
  'v03-frontend': 'codice-ts',
  'v04-security': 'revisione',
  'v05-devops': 'codice',
  'v06-database': 'sql',
  'v07-qa': 'codice',
  'v08-ai-agents': 'strumenti',
  'v09-code-review': 'revisione',
  'v10-product-ux': 'testi',
  'v11-documentation': 'testi',
  'v12-release': 'codice',
};

export function stepKind(verticalId: string | undefined): string {
  return (verticalId && KIND_BY_VERTICAL[verticalId]) || 'codice';
}

/** Judging work and high-risk work are hard; documentation and low-risk checks are easy; the rest is medium. */
export function stepLevel(verticalId: string | undefined, riskLevel?: string): StepLevel {
  if (verticalIsReview(verticalId) || riskLevel === 'high' || riskLevel === 'critical') return 'difficile';
  if (verticalId === 'v11-documentation' || verticalId === 'v10-product-ux') return riskLevel === 'low' ? 'facile' : 'medio';
  return riskLevel === 'low' && !verticalIsHeavy(verticalId) ? 'facile' : 'medio';
}

/** Duration comes from the step itself: a heavy (compile, test, deploy) or hard step is long, a short one is not. */
export function stepDuration(step: Pick<OrchestrationStep, 'verticalId' | 'level' | 'title'>): StepDuration {
  return verticalIsHeavy(step.verticalId) || step.level === 'difficile' || step.title.length > 180 ? 'lunga' : 'breve';
}

/** Claude model alias by difficulty: Opus for hard work and judgement, Sonnet for normal work, Haiku for simple work. Never Fable. */
export function claudeModelFor(kind: string, level: StepLevel): 'opus' | 'sonnet' | 'haiku' {
  if (level === 'difficile' || kind === 'revisione') return 'opus';
  if (level === 'facile') return 'haiku';
  return 'sonnet';
}

const OPENCODE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const FORBIDDEN = /fable/i;

function parseEngineKey(key: string): { provider: string; model?: string } {
  const m = /^(.*?)\s*\[(.*)\]\s*$/.exec(key);
  return m ? { provider: m[1].trim().toLowerCase(), model: m[2].trim().toLowerCase() } : { provider: key.trim().toLowerCase() };
}

/** A provider counts as stopped when any matching entry of the state file is not `libero`. */
export function engineIsStopped(agente: string, modello: string, engines: EnginesState | null): boolean {
  if (!engines) return false;
  const agent = agente.toLowerCase();
  const model = modello.toLowerCase();
  for (const [key, state] of Object.entries(engines.motori)) {
    if (state.trim().toLowerCase() === 'libero') continue;
    const e = parseEngineKey(key);
    if (e.model) {
      if (e.model === model || model.endsWith(`/${e.model}`) || e.model.endsWith(`/${model}`)) return true;
    } else if (e.provider && (agent.includes(e.provider) || e.provider.includes(agent))) {
      return true;
    }
  }
  return false;
}

function candidateKeys(kind: string, level: StepLevel, duration: StepDuration): string[] {
  const other: StepDuration = duration === 'breve' ? 'lunga' : 'breve';
  const generic = kind.split('-')[0];
  const kinds = generic === kind ? [kind] : [kind, generic];
  return kinds.flatMap((k) => [`${k}:${level}:${duration}`, `${k}:${level}:${other}`]);
}

export interface RouteChoice extends StepRoute {
  skipped: string[];
}

/**
 * Picks the agent and model for one step. Walks the matching routes in table order, skips a stopped provider
 * and goes to the next one. Claude entries run the subscription's Opus/Sonnet/Haiku chosen by difficulty;
 * OpenCode entries run the free model of the route, but never on review or heavy verticals, which need the
 * Claude command guard (C-KILL). Returns null when there is no table or no usable route.
 */
export function chooseRoute(
  step: Pick<OrchestrationStep, 'verticalId' | 'title' | 'kind' | 'level'>,
  table: RouteTable | null,
  engines: EnginesState | null,
): RouteChoice | null {
  if (!table) return null;
  const kind = step.kind ?? stepKind(step.verticalId);
  const level = step.level ?? 'medio';
  const guardedOnly = verticalIsHeavy(step.verticalId) || verticalIsReview(step.verticalId);
  const skipped: string[] = [];
  for (const key of candidateKeys(kind, level, stepDuration({ ...step, level }))) {
    for (const entry of table.rotte[key] ?? []) {
      if (FORBIDDEN.test(entry.modello) || FORBIDDEN.test(entry.agente)) continue;
      const isClaude = /claude/i.test(entry.agente);
      const isOpenCode = /opencode/i.test(entry.agente);
      if (!isClaude && !isOpenCode) continue;
      if (isOpenCode && (guardedOnly || !OPENCODE_MODEL.test(entry.modello))) continue;
      if (engineIsStopped(entry.agente, entry.modello, engines)) {
        skipped.push(`${entry.agente} ${entry.modello}`);
        continue;
      }
      const model = isClaude ? claudeModelFor(kind, level) : entry.modello;
      return {
        agent: isClaude ? 'claude-code' : 'opencode',
        model,
        routeKey: key,
        skipped,
        note:
          `model ${model} chosen by route ${key}` +
          (skipped.length ? ` (saltati i fornitori fermi: ${skipped.join(', ')})` : ''),
      };
    }
  }
  return null;
}

/** Sets kind, level and the chosen route on every step of a plan, so the owner sees the models before the plan starts. */
export function annotateStepRoutes(
  steps: OrchestrationStep[],
  riskLevel: string | undefined,
  table: RouteTable | null = loadRouteTable(),
  engines: EnginesState | null = loadEnginesState(),
): void {
  for (const s of steps) {
    s.kind = stepKind(s.verticalId);
    s.level = stepLevel(s.verticalId, riskLevel);
    const choice = chooseRoute(s, table, engines);
    s.route = choice ? { agent: choice.agent, model: choice.model, routeKey: choice.routeKey, note: choice.note } : undefined;
  }
}
