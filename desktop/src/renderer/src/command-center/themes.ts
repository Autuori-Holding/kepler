export type AutCirThemeId =
  | 'catppuccin-mocha'
  | 'catppuccin-latte'
  | 'tokyo-night'
  | 'nord'
  | 'gruvbox-dark'
  | 'rose-pine'
  | 'dracula-pro'
  | 'one-dark-pro'
  | 'everforest';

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
  {
    id: 'everforest',
    name: 'Everforest',
    family: 'Omarchy',
    mode: 'dark',
    tagline: 'Soft forest-green palette readapted from Omarchy Everforest',
    inspiration: 'Omarchy · Everforest',
    palette: {
      bg: '#2d353b',
      surface: '#21272c',
      surface2: '#343f44',
      text: '#d3c6aa',
      accent: '#7fbbb3',
      ok: '#a7c080',
      warn: '#dbbc7f',
      danger: '#e67e80',
      terminalBg: '#181d20',
    },
  },
];

const THEME_BY_ID = new Map<AutCirThemeId, AutCirThemeDefinition>(
  AUTCIR_THEMES.map((theme) => [theme.id, theme]),
);

export function resolveThemeId(raw?: string | null): AutCirThemeId {
  if (!raw) {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches
      ? 'catppuccin-latte'
      : DEFAULT_WORKSPACE_THEME;
  }
  if (raw === 'dark') return DEFAULT_WORKSPACE_THEME;
  if (raw === 'light') return 'catppuccin-latte';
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

