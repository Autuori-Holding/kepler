import { describe, expect, it } from 'vitest';
import { buildContextSnapshot } from './contextSnapshot';

describe('buildContextSnapshot', () => {
  it('keeps the model, the memory titles and the active stack', () => {
    const snapshot = buildContextSnapshot({
      systemInstruction: 'You are Kepler Central Brain',
      model: 'claude-opus-4-5',
      provider: 'anthropic',
      priorTurns: [{ role: 'user' }, { role: 'assistant' }],
      workspaceSummary: 'Attached repo: autcir/kepler',
      memory: [
        { title: 'Push subito', type: 'lesson_learned', scope: 'organization' },
        { title: 'Onda 2 consegnata', type: 'best_practice', scope: 'project' },
      ],
      skills: ['ts-react'],
      mcps: ['context7'],
      plugins: [],
      inputTokens: 1200,
      outputTokens: 300,
    });
    expect(snapshot.model).toBe('claude-opus-4-5');
    expect(snapshot.provider).toBe('anthropic');
    expect(snapshot.historyTurns).toBe(2);
    expect(snapshot.memory.map((m) => m.title)).toEqual(['Push subito', 'Onda 2 consegnata']);
    expect(snapshot.stack).toEqual({ skills: ['ts-react'], mcps: ['context7'], plugins: [] });
    expect(snapshot.systemPromptTruncated).toBe(false);
    expect(snapshot.systemPrompt).toBe('You are Kepler Central Brain');
    expect(snapshot.usage).toEqual({ inputTokens: 1200, outputTokens: 300 });
  });

  it('truncates a long instruction but records its real size', () => {
    const prompt = 'x'.repeat(500);
    const snapshot = buildContextSnapshot({
      systemInstruction: prompt,
      model: 'm',
      provider: 'p',
      priorTurns: [],
      memory: [],
      skills: [],
      mcps: [],
      plugins: [],
      maxPromptChars: 100,
    });
    expect(snapshot.systemPrompt).toHaveLength(100);
    expect(snapshot.systemPromptChars).toBe(500);
    expect(snapshot.systemPromptTruncated).toBe(true);
  });

  it('handles an empty composition without throwing', () => {
    const snapshot = buildContextSnapshot({
      systemInstruction: '',
      model: 'm',
      provider: 'p',
      priorTurns: [],
      memory: [],
      skills: [],
      mcps: [],
      plugins: [],
    });
    expect(snapshot.systemPromptChars).toBe(0);
    expect(snapshot.systemPrompt).toBe('');
    expect(snapshot.historyTurns).toBe(0);
    expect(snapshot.memory).toEqual([]);
  });
});