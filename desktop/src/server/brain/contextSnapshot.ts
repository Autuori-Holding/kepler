import type { BrainTurnContextSnapshot } from '../sqliteStore';

const DEFAULT_MAX_PROMPT_CHARS = 12_000;

export interface ContextSnapshotInput {
  systemInstruction: string;
  model: string;
  provider: string;
  priorTurns: Array<{ role: string }>;
  workspaceSummary?: string;
  memory: Array<{ title: string; type: string; scope: string }>;
  skills: string[];
  mcps: string[];
  plugins: string[];
  inputTokens?: number;
  outputTokens?: number;
  maxPromptChars?: number;
}

/**
 * Freezes what composed an assistant turn so the "why" survives the SSE stream.
 * The full instruction can reach ~18k chars; only a bounded prefix is persisted.
 */
export function buildContextSnapshot(input: ContextSnapshotInput): BrainTurnContextSnapshot {
  const maxChars = input.maxPromptChars ?? DEFAULT_MAX_PROMPT_CHARS;
  const prompt = input.systemInstruction ?? '';
  return {
    model: input.model,
    provider: input.provider,
    systemPromptChars: prompt.length,
    systemPrompt: prompt.slice(0, maxChars),
    systemPromptTruncated: prompt.length > maxChars,
    historyTurns: input.priorTurns.length,
    workspaceSummary: input.workspaceSummary,
    memory: input.memory.map((m) => ({ title: m.title, type: m.type, scope: m.scope })),
    stack: {
      skills: [...input.skills],
      mcps: [...input.mcps],
      plugins: [...input.plugins],
    },
    usage: {
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
    },
  };
}