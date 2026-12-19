import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { listDepth, SafeMarkdownBlocks } from './AntigravityThreadView';

const html = (text: string): string => renderToStaticMarkup(<SafeMarkdownBlocks text={text} />);

describe('the chat markdown', () => {
  it('renders code inside bold as code, with no backticks left over', () => {
    const out = html('1. **`.env` del progetto** (`/x/y.env`)');
    expect(out).toContain('<strong><code');
    expect(out).not.toContain('`');
  });

  it('keeps italic and bold inside each other', () => {
    expect(html('**a *b* c**')).toContain('<strong>a <em>b</em> c</strong>');
  });

  it('measures the depth of a list line', () => {
    expect(listDepth('- top')).toBe(0);
    expect(listDepth('   - child')).toBe(1);
    expect(listDepth('      - grandchild')).toBe(3);
    expect(listDepth('\t- tab')).toBe(1);
    expect(listDepth(' '.repeat(40) + '- deep')).toBe(3);
  });

  it('puts a nested bullet one level under its parent', () => {
    const out = html('1. **x**\n   - child\n2. **y**');
    expect(out).toMatch(/data-depth="0"[^>]*>(?:(?!<\/div>).)*1\./);
    expect(out).toMatch(/data-depth="1"/);
  });
});
