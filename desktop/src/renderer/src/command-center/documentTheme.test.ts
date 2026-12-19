import { describe, expect, it } from 'vitest';
import { applyDocumentTheme } from './documentTheme';

const fakeRoot = (): HTMLElement => ({ dataset: {}, style: {} }) as unknown as HTMLElement;

describe('document theme', () => {
  it('puts the theme on the root so menus mounted on the body inherit it', () => {
    const root = fakeRoot();
    applyDocumentTheme(root, 'catppuccin-mocha', 'dark');
    expect(root.dataset.ccTheme).toBe('catppuccin-mocha');
    expect(root.dataset.ccMode).toBe('dark');
    expect(root.style.colorScheme).toBe('dark');
    applyDocumentTheme(root, 'catppuccin-latte', 'light');
    expect(root.dataset.ccTheme).toBe('catppuccin-latte');
    expect(root.style.colorScheme).toBe('light');
  });
});
