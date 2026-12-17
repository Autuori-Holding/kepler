import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { describe, expect, it } from 'vitest';
import electronConfig from '../electron.vite.config';
import webConfig from '../vite.web.config';
import { rendererCsp } from '../src/main/csp';
import { rendererCspPlugin } from './rendererCsp';

const INDEX = readFileSync(join(__dirname, '../src/renderer/index.html'), 'utf8');

/** index.html as Vite writes it for `command` (serve for dev, build for a packaged app). */
function html(command: 'serve' | 'build', from = INDEX): string {
  const plugin = rendererCspPlugin();
  (plugin.configResolved as (c: ResolvedConfig) => void)({ command } as ResolvedConfig);
  return (plugin.transformIndexHtml as { handler: (html: string) => string }).handler(from);
}

describe('index.html’s Content-Security-Policy', () => {
  it('is the development policy on the development server', () => {
    const content = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html('serve'))![1]!;
    expect(content).toBe(rendererCsp('', { dev: true }));
  });

  it('leaves a build, whose policy app://kepler sends as a header for the deployment it is on', () => {
    const built = html('build');
    expect(built).not.toMatch(/Content-Security-Policy|%KEPLER_CSP%/);
    expect(built).toContain('<meta name="viewport"');
  });

  it('refuses an index.html that lost its placeholder rather than run without a policy', () => {
    for (const command of ['serve', 'build'] as const) expect(() => html(command, '<html><head></head></html>')).toThrow(/%KEPLER_CSP%/);
  });

  it('is filled in by the desktop app’s and the browser preview’s Vite configs', async () => {
    const names = (plugins: unknown) => (plugins as Plugin[]).flat().map((p) => p?.name);
    const mac = await (electronConfig as unknown as (env: { command: string; mode: string }) => Promise<{ renderer: { plugins: unknown } }> | { renderer: { plugins: unknown } })({ command: 'build', mode: 'production' });
    expect(names(mac.renderer.plugins)).toContain('kepler-csp');
    expect(names(webConfig.plugins)).toContain('kepler-csp');
  });
});
