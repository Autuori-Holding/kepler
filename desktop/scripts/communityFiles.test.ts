import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(join(__dirname, '..', path), 'utf8');
const security = read('SECURITY.md');
const conduct = read('CODE_OF_CONDUCT.md');
const issueConfig = read('.github/ISSUE_TEMPLATE/config.yml');
const email = /[^@\s<(]+@[^@\s>)]+\.[a-z]+/i;

describe('security and conduct contacts', () => {
  it('sends vulnerability reports to GitHub private vulnerability reporting', () => {
    expect(security).toContain('https://github.com/StudioCentOS/kepler/security/advisories/new');
    expect(security).toContain('**Report a vulnerability**');
    expect(issueConfig).toContain('url: https://github.com/StudioCentOS/kepler/security/advisories/new');
  });

  it('is provided as is, with no response times', () => {
    expect(security).toMatch(/provided as is/);
    expect(security).not.toMatch(/business days|within \d+ days/);
  });

  it('sends conduct reports to GitHub instead of an address', () => {
    expect(conduct).toMatch(/\*\*Report content\*\*/);
    expect(issueConfig).toContain('CODE_OF_CONDUCT.md#enforcement');
  });

  it('names no email address', () => {
    for (const text of [security, conduct, issueConfig]) {
      expect(text).not.toMatch(/mailto:/);
      expect(text).not.toMatch(email);
    }
  });
});
