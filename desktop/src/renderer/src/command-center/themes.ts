export type AutCirThemeId =
  | 'kepler-night'
  | 'vdo-studio'
  | 'antigravity-dark'
  | 'antigravity-light'
  | 'claude-parchment'
  | 'catppuccin-mocha'
  | 'catppuccin-latte'
  | 'tokyo-night'
  | 'nord'
  | 'gruvbox-dark'
  | 'rose-pine'
  | 'dracula-pro'
  | 'one-dark-pro';

export interface ThemePalettePreview {
  bg: string;
  surface: string;
  surface2: string;
  text: string;
  accent: string;
  ok: string;
  warn: string;
  danger: string;
  terminalBg: string;
}

export interface AutCirThemeDefinition {
  id: AutCirThemeId;
  name: string;
  family: 'Kepler' | 'Antigravity' | 'Design.md' | 'Omarchy';
  mode: 'dark' | 'light';
  tagline: string;
  inspiration: string;
  palette: ThemePalettePreview;
}

export const DEFAULT_WORKSPACE_THEME: AutCirThemeId = 'catppuccin-mocha';

export const THEME_STORAGE_KEY = 'autcir_theme_id';

export const AUTCIR_THEMES: AutCirThemeDefinition[] = [
  {
    id: 'kepler-night',
    name: 'Kepler Night',
    family: 'Kepler',
    mode: 'dark',
    tagline: 'Neutral black with one blue-violet accent for actions and live work',
    inspiration: 'Kepler',
    palette: {
      bg: '#151517',
      surface: '#0c0c0e',
      surface2: '#1f1f23',
      text: '#f4f4f5',
      accent: '#939bff',
      ok: '#4ade80',
      warn: '#fbbf24',
      danger: '#f87171',
      terminalBg: '#0c0c0e',
    },
  },
  {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Soothing pastel dark palette with velvety mauve highlights and deep crust chrome',
    inspiration: 'Omarchy · Catppuccin Mocha',
    palette: {
      bg: '#1e1e2e',
      surface: '#181825',
      surface2: '#313244',
      text: '#cdd6f4',
      accent: '#cba6f7',
      ok: '#a6e3a1',
      warn: '#f9e2af',
      danger: '#f38ba8',
      terminalBg: '#11111b',
    },
  },
  {
    id: 'vdo-studio',
    name: 'Kepler',
    family: 'Kepler',
    mode: 'dark',
    tagline: 'Deep-space navy with gold controls',
    inspiration: 'Kepler',
    palette: {
      bg: '#0a0f19',
      surface: '#111927',
      surface2: '#182335',
      text: '#e6edf7',
      accent: '#f0b85a',
      ok: '#76c7a1',
      warn: '#f1bf80',
      danger: '#f3a5ab',
      terminalBg: '#0b111c',
    },
  },
  {
    id: 'antigravity-dark',
    name: 'Antigravity Carbon',
    family: 'Antigravity',
    mode: 'dark',
    tagline: 'Signature carbon graphite canvas with concentric inset depth',
    inspiration: 'Antigravity IDE',
    palette: {
      bg: '#232530',
      surface: '#1b1d25',
      surface2: '#2f323f',
      text: '#eceef2',
      accent: '#8ab4f8',
      ok: '#5bb974',
      warn: '#f6ad55',
      danger: '#f28b82',
      terminalBg: '#12141b',
    },
  },
  {
    id: 'antigravity-light',
    name: 'Antigravity Studio',
    family: 'Antigravity',
    mode: 'light',
    tagline: 'High-clarity studio white workspace with neutral cool surfaces and precision cobalt',
    inspiration: 'Google Antigravity Light',
    palette: {
      bg: '#ffffff',
      surface: '#f7f8fa',
      surface2: '#f1f3f6',
      text: '#1b1d21',
      accent: '#1456b3',
      ok: '#137333',
      warn: '#9c5300',
      danger: '#c5221f',
      terminalBg: '#0e1013',
    },
  },
  {
    id: 'claude-parchment',
    name: 'Claude Editorial',
    family: 'Design.md',
    mode: 'light',
    tagline: 'Warm literary parchment canvas, terracotta focal accent, and deep charcoal ink',
    inspiration: 'getdesign.md/claude/design-md',
    palette: {
      bg: '#f5f4ed',
      surface: '#f0eee6',
      surface2: '#e8e6dc',
      text: '#141413',
      accent: '#c96442',
      ok: '#2f6f4e',
      warn: '#a6601a',
      danger: '#b83c2c',
      terminalBg: '#141413',
    },
  },
  {
    id: 'catppuccin-latte',
    name: 'Catppuccin Latte',
    family: 'Omarchy',
    mode: 'light',
    tagline: 'Daylight pastel companion to Mocha with crisp mauve accents and soft mantle chrome',
    inspiration: 'Omarchy · Catppuccin Latte',
    palette: {
      bg: '#eff1f5',
      surface: '#e6e9ef',
      surface2: '#dce0e8',
      text: '#383a50',
      accent: '#7c2ee6',
      ok: '#1f6613',
      warn: '#8e5300',
      danger: '#c40d35',
      terminalBg: '#1e1e2e',
    },
  },
  {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Midnight indigo canvas illuminated by electric Tokyo cobalt and crisp storm grays',
    inspiration: 'Omarchy · Tokyo Night',
    palette: {
      bg: '#1a1b26',
      surface: '#16161e',
      surface2: '#24283b',
      text: '#c0caf5',
      accent: '#7aa2f7',
      ok: '#9ece6a',
      warn: '#e0af68',
      danger: '#f7768e',
      terminalBg: '#13141c',
    },
  },
  {
    id: 'nord',
    name: 'Nord Arctic',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Polar night slate surfaces balanced with frost glacier cyan and aurora status tones',
    inspiration: 'Omarchy · Nord',
    palette: {
      bg: '#2e3440',
      surface: '#272c36',
      surface2: '#3b4252',
      text: '#eceff4',
      accent: '#88c0d0',
      ok: '#a3be8c',
      warn: '#ebcb8b',
      danger: '#bf616a',
      terminalBg: '#222731',
    },
  },
  {
    id: 'gruvbox-dark',
    name: 'Gruvbox Dark',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Retro warm charcoal surfaces with amber-orange punch and high-legibility cream text',
    inspiration: 'Omarchy · Gruvbox',
    palette: {
      bg: '#282828',
      surface: '#1d2021',
      surface2: '#3c3836',
      text: '#ebdbb2',
      accent: '#fe8019',
      ok: '#b8bb26',
      warn: '#fabd2f',
      danger: '#fb4934',
      terminalBg: '#181a1b',
    },
  },
  {
    id: 'rose-pine',
    name: 'Rosé Pine',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'All natural pine, faux fur, and understated iris & foam highlights for deep focus',
    inspiration: 'Omarchy · Rosé Pine',
    palette: {
      bg: '#191724',
      surface: '#1f1d2e',
      surface2: '#26233a',
      text: '#e0def4',
      accent: '#c4a7e7',
      ok: '#9ccfd8',
      warn: '#f6c177',
      danger: '#eb6f92',
      terminalBg: '#14121f',
    },
  },
  {
    id: 'dracula-pro',
    name: 'Dracula Pro',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Iconic obsidian violet workspace with crisp orchid accents and electric mint status',
    inspiration: 'Dracula Official IDE',
    palette: {
      bg: '#21222c',
      surface: '#191a21',
      surface2: '#282a36',
      text: '#f8f8f2',
      accent: '#bd93f9',
      ok: '#50fa7b',
      warn: '#f1fa8c',
      danger: '#ff5555',
      terminalBg: '#16171d',
    },
  },
  {
    id: 'one-dark-pro',
    name: 'One Dark Pro',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Balanced Atom & VS Code classic charcoal slate with sky-blue and sage highlights',
    inspiration: 'VS Code · One Dark Pro',
    palette: {
      bg: '#282c34',
      surface: '#21252b',
      surface2: '#2c313c',
      text: '#abb2bf',
      accent: '#61afef',
      ok: '#98c379',
      warn: '#e5c07b',
      danger: '#e06c75',
      terminalBg: '#1d2026',
    },
  },
];

const THEME_BY_ID = new Map<AutCirThemeId, AutCirThemeDefinition>(
  AUTCIR_THEMES.map((theme) => [theme.id, theme]),
);

export function resolveThemeId(raw?: string | null): AutCirThemeId {
  if (!raw) return DEFAULT_WORKSPACE_THEME;
  if (raw === 'dark') return DEFAULT_WORKSPACE_THEME;
  if (raw === 'light') return 'antigravity-light';
  return THEME_BY_ID.has(raw as AutCirThemeId) ? (raw as AutCirThemeId) : DEFAULT_WORKSPACE_THEME;
}

export function getThemeById(themeId: AutCirThemeId): AutCirThemeDefinition {
  return THEME_BY_ID.get(themeId) ?? AUTCIR_THEMES[0];
}

export type ThemeCollectionFilter = 'all' | 'kepler' | 'omarchy' | 'editorial';

export function filterThemesByCollection(
  collection: ThemeCollectionFilter,
  query = '',
): AutCirThemeDefinition[] {
  const q = query.trim().toLowerCase();
  return AUTCIR_THEMES.filter((t) => {
    if (collection === 'kepler' && t.family !== 'Kepler' && t.family !== 'Antigravity') return false;
    if (collection === 'omarchy' && t.family !== 'Omarchy') return false;
    if (collection === 'editorial' && t.family !== 'Design.md') return false;
    if (!q) return true;
    return (
      t.name.toLowerCase().includes(q) ||
      t.family.toLowerCase().includes(q) ||
      t.tagline.toLowerCase().includes(q) ||
      t.inspiration.toLowerCase().includes(q)
    );
  });
}

export function filterThemes(
  modeFilter: 'all' | 'dark' | 'light',
  query = '',
): AutCirThemeDefinition[] {
  const q = query.trim().toLowerCase();
  return AUTCIR_THEMES.filter((t) => {
    if (modeFilter !== 'all' && t.mode !== modeFilter) return false;
    if (!q) return true;
    return (
      t.name.toLowerCase().includes(q) ||
      t.family.toLowerCase().includes(q) ||
      t.tagline.toLowerCase().includes(q) ||
      t.inspiration.toLowerCase().includes(q)
    );
  });
}

