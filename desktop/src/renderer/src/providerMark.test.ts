import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { PROVIDER_LABELS } from '../../shared/capyModels';

vi.mock('./overlay', () => ({ agentLogo: undefined }));
vi.mock('./brands', () => ({ brandLogo: (b: string) => `/brands/${b}.svg` }));

const { MODEL_MARKS, ModelProviderMark, ProviderMark } = await import('./ProviderMark');
const html = (provider: string) => renderToStaticMarkup(createElement(ModelProviderMark, { provider }));

/** Every company prefix in Capy's catalog (GET /v1/models) as of Nov 2026, plus the ones Kepler has a label for. */
const CATALOG = ['anthropic', 'openai', 'google', 'xai', 'moonshotai', 'zai', 'deepseek', 'qwen', 'minimax', 'xiaomi', 'tencent', 'meituan', 'meta', 'nvidia', 'particle', 'thinkingmachines'];
const PROVIDERS = [...new Set([...CATALOG, ...Object.keys(PROVIDER_LABELS)])];
/** No official vector mark: these show their initial. */
const LETTER = ['thinkingmachines'];

describe('model picker: a mark for every company in the catalog', () => {
  it('maps every company to an official mark or, for the few without one, the letter fallback', () => {
    for (const p of PROVIDERS) expect(p in MODEL_MARKS || LETTER.includes(p), p).toBe(true);
    for (const p of LETTER) expect(MODEL_MARKS[p], p).toBeUndefined();
  });

  it('draws the mark from the brand files: one-colour as a mask, colour as an image, light and dark as a pair', () => {
    for (const p of Object.keys(MODEL_MARKS)) expect(html(p), p).toMatch(/\/brands\/[a-z-]+\.svg/);
    expect(html('xai')).toContain('mask:url(&quot;/brands/grok.svg&quot;)');
    expect(html('anthropic')).toContain('<span class="pmark-color" aria-hidden="true" style="width:14px;height:14px;transform:scale(1.05)"><img src="/brands/claude-clay.svg" alt=""/></span>');
    expect(html('openai')).toContain('<img class="lt" src="/brands/openai-light.svg" alt=""/><img class="dk" src="/brands/openai-dark.svg" alt=""/>');
    expect(html('google')).toContain('<span class="pmark-color" aria-hidden="true" style="width:14px;height:14px;transform:scale(1.15)"><img src="/brands/gemini.svg" alt=""/></span>');
    expect(html('moonshotai')).toContain('<img class="lt" src="/brands/kimi-light.svg" alt=""/><img class="dk" src="/brands/kimi-dark.svg" alt=""/>');
  });

  it('shows the initial for companies without a mark, and for any company Capy adds later', () => {
    expect(html('thinkingmachines')).toMatch(/^<span class="pmark-letter" aria-hidden="true" style="width:14px;height:14px;[^"]*">T<\/span>$/);
    expect(html('acme')).toContain('>A</span>');
  });
});

describe('agent marks', () => {
  it("draws Capy's own mark, light and dark, never a stand-in icon", () => {
    const h = renderToStaticMarkup(createElement(ProviderMark, { provider: 'capy', size: 20 }));
    expect(h).toContain('src="/brands/capy-light.svg"');
    expect(h).toContain('src="/brands/capy-dark.svg"');
    expect(h).not.toContain('lucide');
  });
});
