import { describe, expect, it } from 'vitest';
import type { HerdrCliProfile } from '../../../shared/commandCenter';
import { cliStateLabel, cliUnavailableReason, groupCliChoices } from './composerCliChoices';

function cli(overrides: Partial<HerdrCliProfile> & Pick<HerdrCliProfile, 'id' | 'name'>): HerdrCliProfile {
  return {
    binary: overrides.id,
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: [],
    defaultCapabilities: [],
    notes: '',
    ...overrides,
  };
}

describe('composer CLI choices', () => {
  it('keeps installed CLIs selectable and puts the rest in their own group', () => {
    const catalog = [
      cli({ id: 'claude-code', name: 'Claude Code', binaryInstalledLocally: true }),
      cli({ id: 'gemini-cli', name: 'Gemini CLI', binaryInstalledLocally: false }),
      cli({ id: 'codex-cli', name: 'Codex CLI', binaryInstalledLocally: true }),
    ];

    const groups = groupCliChoices(catalog);

    expect(groups.installed.map((c) => c.id)).toEqual(['claude-code', 'codex-cli']);
    expect(groups.unavailable.map((c) => c.id)).toEqual(['gemini-cli']);
  });

  it('says installed, never ready, because sign-in is not probed', () => {
    const installed = cli({
      id: 'claude-code',
      name: 'Claude Code',
      binaryInstalledLocally: true,
      localVersion: '2.1.0',
      models: ['sonnet', 'opus'],
    });

    expect(cliStateLabel(installed)).toBe('Installed 2.1.0 · sign-in unverified · 2 models');
  });

  it('gives the reason and the binary to install for an unavailable CLI', () => {
    const missing = cli({ id: 'gemini-cli', name: 'Gemini CLI', binary: 'gemini' });

    expect(cliStateLabel(missing)).toBe('Not installed');
    expect(cliUnavailableReason(missing)).toBe(
      'Gemini CLI is not installed on this machine. Install the gemini binary to use it.',
    );
  });
});
