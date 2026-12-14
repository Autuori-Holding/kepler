import { test } from 'vitest';
import assert from 'node:assert/strict';
import {
  AUTCIR_THEMES,
  filterThemesByCollection,
  getThemeById,
  resolveThemeId,
} from './themes';

test('theme registry includes Kepler, Antigravity, Design.md, and Omarchy IDE palettes', () => {
  assert.ok(AUTCIR_THEMES.length >= 10);
  const ids = new Set(AUTCIR_THEMES.map((t) => t.id));
  assert.ok(ids.has('vdo-studio'));
  assert.ok(ids.has('antigravity-dark'));
  assert.ok(ids.has('claude-parchment'));
  assert.ok(ids.has('catppuccin-mocha'));
  assert.ok(ids.has('catppuccin-latte'));
  assert.ok(ids.has('tokyo-night'));
  assert.ok(ids.has('nord'));
  assert.ok(ids.has('gruvbox-dark'));
  assert.ok(ids.has('rose-pine'));
});

test('resolveThemeId resolves explicit IDE themes and falls back to the base palette', () => {
  assert.equal(resolveThemeId('catppuccin-mocha'), 'catppuccin-mocha');
  assert.equal(resolveThemeId('tokyo-night'), 'tokyo-night');
  assert.equal(resolveThemeId('unknown-theme'), 'catppuccin-mocha');
  assert.equal(resolveThemeId(null), 'catppuccin-mocha');
  assert.equal(getThemeById('claude-parchment').palette.accent, '#c96442');
});

test('filterThemesByCollection narrows by IDE theme collection and search query', () => {
  const omarchyThemes = filterThemesByCollection('omarchy');
  assert.ok(omarchyThemes.length >= 6);
  assert.ok(omarchyThemes.every((t) => t.family === 'Omarchy'));

  const editorialThemes = filterThemesByCollection('editorial');
  assert.ok(editorialThemes.some((t) => t.id === 'claude-parchment'));

  const catppuccin = filterThemesByCollection('all', 'catppuccin');
  assert.equal(catppuccin.length, 2);
});
