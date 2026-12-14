import { describe, expect, it } from 'vitest';
import { curatedMcpSummary, extensionSummary, registryMcpSummary, skillSummary } from './installSummary';

describe('install summaries', () => {
  it('says a registry server without an https address runs a downloaded program', () => {
    const summary = registryMcpSummary({ name: 'acme/files', version: '2.0.0', source: 'git+ssh://example' });
    expect(summary.reviewed).toBe(false);
    expect(summary.publisher).toBe('acme');
    expect(summary.can).toEqual(['Run this program on your machine: npx -y acme/files']);
  });

  it('says where a remote server sends data', () => {
    const summary = registryMcpSummary({ name: 'files', version: '', remote: 'https://mcp.example.com' });
    expect(summary.publisher).toBe('Unknown');
    expect(summary.can[0]).toContain('https://mcp.example.com');
  });

  it('lists tools and the secret of a catalog server', () => {
    const summary = curatedMcpSummary({ name: 'Git', transport: 'stdio', defaultCommand: 'git-mcp', tools: ['log'], secretEnvVar: 'GIT_TOKEN_NAME' });
    expect(summary.can).toEqual(['Run this program on your machine: git-mcp', 'Offer these tools: log', 'Needs a secret you provide later: GIT_TOKEN_NAME']);
  });

  it('keeps unreviewed sources marked', () => {
    expect(extensionSummary({ namespace: 'ms', name: 'python', title: '', version: '1' }).reviewed).toBe(false);
    expect(skillSummary({ name: 'S', requiredCapabilities: [] }).can).toHaveLength(1);
  });
});
