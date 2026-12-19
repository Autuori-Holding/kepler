import { describe, expect, it } from 'vitest';
import { cliModelLabel } from './ModelMenu';

describe('model labels in the menu', () => {
  it('writes the Claude Code families as names', () => {
    expect(cliModelLabel({ id: 'claude-code' }, 'sonnet')).toBe('Sonnet');
  });

  it('leaves other CLIs model ids as they are', () => {
    expect(cliModelLabel({ id: 'codex-cli' }, 'gpt-5')).toBe('gpt-5');
    expect(cliModelLabel({ id: 'codex-cli' }, '')).toBe('Its own default');
  });
});
