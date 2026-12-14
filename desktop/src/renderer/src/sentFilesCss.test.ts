import { readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = import.meta.dirname;
const sheets = readdirSync(root, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.css'))
  .map((f) => ({ name: relative(root, resolve(root, f)), css: readFileSync(resolve(root, f), 'utf8') }));
const styling = (cls: string) => sheets.filter((s) => new RegExp(`\\.${cls}(?![\\w-])`).test(s.css)).map((s) => s.name);

describe('the files row under a chat message', () => {
  it('is styled only by the chat stylesheet, so another screen loading its CSS cannot draw a box behind it', () => {
    expect(styling('ag-files')).toEqual(['uploads.css']);
    expect(styling('ag-file')).toEqual(['uploads.css']);
  });

  it('has no border or background of its own, only the thumbnails and chips inside it do', () => {
    const rule = readFileSync(resolve(root, 'uploads.css'), 'utf8').match(/(?:^|\n)\.ag-files\{([^}]*)\}/)![1]!;
    expect(rule).toContain('justify-content:flex-end');
    expect(rule).not.toMatch(/background|border/);
  });
});
