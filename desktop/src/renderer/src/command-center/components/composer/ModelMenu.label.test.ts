import { describe, expect, it } from 'vitest';
import { cliModelLabel, openCodeParts } from './ModelMenuPanel';

describe('model labels in the menu', () => {
  it('writes the Claude Code families as names', () => {
    expect(cliModelLabel({ id: 'claude-code' }, 'sonnet')).toBe('Sonnet');
  });

  it('leaves other CLIs model ids as they are', () => {
    expect(cliModelLabel({ id: 'codex-cli' }, 'gpt-5')).toBe('gpt-5');
    expect(cliModelLabel({ id: 'codex-cli' }, '')).toBe('Its own default');
  });

  it('shows an OpenCode model without its provider and says whose it is beside it', () => {
    expect(cliModelLabel({ id: 'opencode' }, 'opencode/deepseek-v4.1-flash-free')).toBe('deepseek-v4.1-flash-free');
    expect(openCodeParts('opencode/deepseek-v4.1-flash-free')).toEqual({ provider: 'Zen', model: 'deepseek-v4.1-flash-free' });
    expect(openCodeParts('openvidia/nvidia/nemotron-3-ultra-550b-a55b')).toEqual({
      provider: 'OpenVidia',
      model: 'nvidia/nemotron-3-ultra-550b-a55b',
    });
    expect(openCodeParts('openrouter-free/z-ai/glm-5.3:free').provider).toBe('OpenRouter');
    expect(openCodeParts('plain').provider).toBe('');
  });
});
