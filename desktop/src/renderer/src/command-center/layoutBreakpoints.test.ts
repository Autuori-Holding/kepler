import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LEFT_OVERLAY_MAX, RIGHT_OVERLAY_MAX } from './workspaceLayout';

const here = dirname(fileURLToPath(import.meta.url));

function css(name: string): string {
  return readFileSync(join(here, name), 'utf8');
}

/** The text of every `@media (max-width: <px>px) { ... }` block, keyed by the width. */
function maxWidthBlocks(source: string): Array<{ width: number; body: string }> {
  const blocks: Array<{ width: number; body: string }> = [];
  const open = /@media \(max-width: (\d+)px\) \{/g;
  for (let match = open.exec(source); match; match = open.exec(source)) {
    let depth = 1;
    let index = open.lastIndex;
    while (depth > 0 && index < source.length) {
      const char = source[index++];
      if (char === '{') depth += 1;
      else if (char === '}') depth -= 1;
    }
    blocks.push({ width: Number(match[1]), body: source.slice(open.lastIndex, index - 1) });
  }
  return blocks;
}

/** The widths of the media queries that hold a rule mentioning `needle`. */
function widthsWith(source: string, needle: string): number[] {
  return maxWidthBlocks(source)
    .filter((block) => block.body.includes(needle))
    .map((block) => block.width);
}

describe('where the sidebars float over the work', () => {
  it('floats the left sidebar at the width the code treats as narrow', () => {
    for (const file of ['commandCenter.css', 'keplerIde.css']) {
      const widths = widthsWith(css(file), '.kp-left');
      expect(widths, file).not.toHaveLength(0);
      expect(new Set(widths), file).toEqual(new Set([LEFT_OVERLAY_MAX]));
    }
  });

  it('does not hide the left resizer while the sidebar is still docked', () => {
    expect(widthsWith(css('keplerIde.css'), '.kp-shell > .kp-resizer-v')).toEqual([LEFT_OVERLAY_MAX]);
  });

  it('floats the right panel at the width the code treats as narrow', () => {
    expect(widthsWith(css('keplerIde.css'), '.kp-right.kp-ag-right')).toContain(RIGHT_OVERLAY_MAX);
  });

  it('keeps a dialog above the floating sidebar', () => {
    const calm = css('calm.css');
    const dialog = /\.kp-team-backdrop \{[^}]*z-index: (\d+)/.exec(calm);
    expect(dialog).not.toBeNull();
    expect(Number(dialog![1])).toBeGreaterThan(80);
  });
});
