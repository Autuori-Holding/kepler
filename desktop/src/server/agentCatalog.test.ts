import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parseHeader, scanCatalog } from './agentCatalog';

const root = mkdtempSync(join(tmpdir(), 'kepler-catalog-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const agent = (name: string) => `---\nname: ${name}\ndescription: >\n  Does ${name}\n  well.\n---\nYou are ${name}.\n`;

describe('agent catalog', () => {
  it('reads a folded description and ignores files without a header', () => {
    expect(parseHeader(agent('QA'))).toEqual({ name: 'QA', description: 'Does QA well.', body: 'You are QA.' });
    expect(parseHeader('# Just a readme')).toBeNull();
    expect(parseHeader('---\ndescription: Reviews Rust\n---\nYou review.')?.name).toBe('');
  });

  it('scans divisions and skips symlinks', () => {
    mkdirSync(join(root, 'mine'), { recursive: true });
    mkdirSync(join(root, 'set', 'engineering'), { recursive: true });
    writeFileSync(join(root, 'mine', 'rust-expert.md'), agent('Rust'));
    writeFileSync(join(root, 'mine', 'sec-reviewer.md'), agent('Security review'));
    writeFileSync(join(root, 'set', 'engineering', 'engineering-frontend-developer.md'), agent('Frontend'));
    writeFileSync(join(root, 'set', 'README.md'), '# not an agent');
    symlinkSync(join(root, 'mine', 'rust-expert.md'), join(root, 'set', 'engineering', 'linked.md'));

    const catalog = scanCatalog([
      { label: 'Yours', dir: join(root, 'mine') },
      { label: 'Agency', dir: join(root, 'set') },
    ]);
    expect(catalog.map((item) => item.id).sort()).toEqual(['catalog-agency-engineering-frontend-developer', 'catalog-yours-rust-expert', 'catalog-yours-sec-reviewer']);
    expect(catalog.find((item) => item.source === 'Agency')?.division).toBe('engineering');

  });
});
