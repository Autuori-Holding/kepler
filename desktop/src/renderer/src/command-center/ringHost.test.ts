// A field inside a container that draws the focus ring (the composer, the address bar) must not
// draw a second, nested rectangle. The global `.cc-root textarea:focus-visible` outline (0,2,1)
// beat the composer's own `outline: none` (0,2,0), so the composer showed two frames.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const here = __dirname;
const read = (rel: string): string => fs.readFileSync(path.join(here, rel), 'utf8');
const css = read('commandCenter.css');

/** The declaration block of the first rule whose selector list contains `selector` exactly. */
function block(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`).exec(source);
  expect(match, `rule "${selector}" is missing`).not.toBeNull();
  return match?.[1] ?? '';
}

describe('focus ring drawn once by the container', () => {
  it('draws the ring on the container, as an outline that Forced Colors Mode keeps', () => {
    const rule = block(css, '.cc-root .cc-ring-host:has(:is(input, textarea):focus-visible)');
    expect(rule).toMatch(/outline:\s*2px solid var\(--cc-accent\)/);
  });

  it('silences the field inside it, with more weight than the global field outline', () => {
    const field = block(css, '.cc-root .cc-ring-host :is(input, textarea):focus-visible');
    expect(field).toMatch(/outline:\s*none/);
    // `.cc-root textarea:focus-visible` weighs (0,2,1); this selector weighs (0,3,1).
    expect(css).toContain('.cc-root textarea:focus-visible,');
  });

  it('keeps the global ring for every field that is not inside such a container', () => {
    expect(css).toMatch(/\.cc-root textarea:focus-visible,\s*\.cc-root \[tabindex\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cc-accent\)/);
  });

  it('marks the composer and the address bar as ring hosts', () => {
    expect(read('views/AntigravityComposer.tsx')).toMatch(/ag-composer-card kp-composer cc-ring-host/);
    expect(read('components/KeplerRightSidebar.tsx')).toMatch(/kp-ag-omni-pill cc-ring-host/);
  });

  it('does not let the composer hide its own focus without a host to draw it', () => {
    const composer = read('components/composer/composer.css');
    if (/\.kp-composer \.ag-composer-textarea\s*\{[^}]*outline:\s*none/.test(composer)) {
      expect(read('views/AntigravityComposer.tsx')).toContain('cc-ring-host');
    }
  });
});
