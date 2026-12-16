import { useMemo, useState } from 'react';
import { Check, Palette, Search } from 'lucide-react';
import {
  AUTCIR_THEMES,
  filterThemesByCollection,
  getThemeById,
  type AutCirThemeDefinition,
  type AutCirThemeId,
  type ThemeCollectionFilter,
} from '../themes';
import { EmptyStateCard, FilterChipBar } from '../components/UiStates';
import { contrastRatioHex } from '../uiPrimitives';

export interface ThemeStudioViewProps {
  activeThemeId: AutCirThemeId;
  onSelectTheme: (themeId: AutCirThemeId) => void;
  embedded?: boolean;
}

type ThemeFilterId = ThemeCollectionFilter | 'dark' | 'light';

const TOKEN_SWATCHES: ReadonlyArray<{ label: string; token: string }> = [
  { label: 'Canvas', token: '--cc-bg' },
  { label: 'Surface', token: '--cc-surface' },
  { label: 'Accent', token: '--cc-accent' },
  { label: 'Body', token: '--cc-text' },
  { label: 'Secondary', token: '--cc-text-2' },
  { label: 'OK', token: '--cc-ok' },
  { label: 'Warn', token: '--cc-warn' },
  { label: 'Danger', token: '--cc-danger' },
  { label: 'Terminal', token: '--cc-term-bg' },
];

export function ThemeStudioView({ activeThemeId, onSelectTheme, embedded = false }: ThemeStudioViewProps) {
  const [filterId, setFilterId] = useState<ThemeFilterId>('all');
  const [query, setQuery] = useState('');

  const activeTheme = getThemeById(activeThemeId);

  const counts = useMemo(() => {
    const dark = AUTCIR_THEMES.filter((t) => t.mode === 'dark').length;
    const light = AUTCIR_THEMES.filter((t) => t.mode === 'light').length;
    const kepler = AUTCIR_THEMES.filter((t) => t.family === 'Kepler' || t.family === 'Antigravity').length;
    const omarchy = AUTCIR_THEMES.filter((t) => t.family === 'Omarchy').length;
    const editorial = AUTCIR_THEMES.filter((t) => t.family === 'Design.md').length;
    return { all: AUTCIR_THEMES.length, dark, light, kepler, omarchy, editorial };
  }, []);

  const filtered = useMemo(() => {
    if (filterId === 'dark' || filterId === 'light') {
      const base = filterThemesByCollection('all', query);
      return base.filter((t) => t.mode === filterId);
    }
    return filterThemesByCollection(filterId, query);
  }, [filterId, query]);

  return (
    <div className={embedded ? 'ag-theme-studio ag-theme-studio-embedded' : 'ag-theme-studio'}>
      {!embedded ? (
        <header className="ag-theme-studio-header">
          <div>
            <div className="ag-theme-studio-eyebrow">
              <Palette size={13} aria-hidden="true" />
              <span>IDE Theme Store</span>
            </div>
            <h1 className="ag-theme-studio-title">Workspace Themes</h1>
            <p className="ag-theme-studio-sub">
              Apply a full IDE token set across the editor, agent threads, terminal, and sidebars with live preview.
            </p>
          </div>
          <div className="ag-theme-active-summary">
            <span className="ag-theme-active-label">Active theme</span>
            <strong className="ag-theme-active-name">{activeTheme.name}</strong>
            <span className="cc-row-meta">
              {activeTheme.mode === 'light' ? 'Light' : 'Dark'} · {activeTheme.family} · {activeTheme.inspiration}
            </span>
          </div>
        </header>
      ) : (
        <div className="kp-view-header">
          <div>
            <h2 className="kp-overview-card-title">
              <Palette size={15} aria-hidden="true" />
              <span>Workspace Themes</span>
            </h2>
            <p className="kp-view-subtitle">
              Body contrast measured on the active theme: {contrastRatioHex(activeTheme.palette.text, activeTheme.palette.bg).toFixed(1)}:1.
              Borders, icons and interaction states are shown, not claimed.
            </p>
          </div>
        </div>
      )}

      <div className="ag-theme-toolbar">
        <div className="kp-search-field">
          <Search size={14} aria-hidden="true" />
          <input
            aria-label="Filter IDE themes"
            className="cc-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search themes (Claude, Tokyo Night, Catppuccin, Nord, Gruvbox)..."
          />
        </div>
        <FilterChipBar
          ariaLabel="Filter themes by tone or collection"
          selectedId={filterId}
          onSelect={(id) => setFilterId(id as ThemeFilterId)}
          options={[
            { id: 'all', label: 'All', count: counts.all },
            { id: 'dark', label: 'Dark', count: counts.dark },
            { id: 'light', label: 'Light', count: counts.light },
            { id: 'omarchy', label: 'Omarchy IDE', count: counts.omarchy },
          ]}
        />
      </div>

      {/* Active Theme Live Token Strip — renders actual computed CSS custom properties */}
      <section className="ag-theme-token-strip" aria-label="Active theme live tokens" data-cc-theme={activeTheme.id}>
        <div className="kp-theme-active-meta">
          <strong>{activeTheme.name}</strong>
          <span className="cc-row-meta">
            {activeTheme.mode === 'light' ? 'Light' : 'Dark'} · {activeTheme.family} · {activeTheme.inspiration}
          </span>
        </div>
        <div className="kp-theme-live-swatches">
          {TOKEN_SWATCHES.map(({ label, token }) => (
            <div key={token} className="kp-theme-swatch-chip" title={`${label} (${token})`}>
              <span className="kp-theme-swatch-dot" style={{ background: `var(${token})` }} aria-hidden="true" />
              <span>{label}</span>
              <code className="cc-mono">{token}</code>
            </div>
          ))}
        </div>
      </section>

      {/* Live Theme Gallery — each preview scopes data-cc-theme so tokens render directly */}
      {filtered.length === 0 ? (
        <EmptyStateCard
          icon={<Palette size={20} />}
          title="No matching themes"
          description={`No IDE themes match "${query}". Clear your search or switch the filter to view all ${AUTCIR_THEMES.length} themes.`}
          actionLabel="Reset filters"
          onAction={() => {
            setQuery('');
            setFilterId('all');
          }}
        />
      ) : (
        <div className="ag-theme-grid">
          {filtered.map((theme) => (
            <ThemeCard
              key={theme.id}
              theme={theme}
              active={theme.id === activeThemeId}
              onSelect={() => onSelectTheme(theme.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function ThemeCard({
  theme,
  active,
  onSelect,
}: {
  theme: AutCirThemeDefinition;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      className={`ag-theme-card ${active ? 'active' : ''}`}
      onClick={onSelect}
      aria-pressed={active}
    >
      {/* Scoped Live Token Preview using real data-cc-theme CSS tokens */}
      <div className="kp-theme-live-preview" data-cc-theme={theme.id} aria-hidden="true">
        <div className="kp-theme-live-bar">
          <span className="kp-theme-live-title">Mission workspace</span>
          <span className="kp-theme-live-accent-pill">Ready</span>
        </div>
        <div className="kp-theme-live-surface">
          <div className="kp-theme-live-body">Body text on surface (--cc-text)</div>
          <div className="kp-theme-live-sub">Secondary metadata (--cc-text-2)</div>
        </div>
        <div className="kp-theme-live-swatches">
          <span className="kp-theme-swatch-chip">
            <span className="kp-theme-swatch-dot" style={{ background: 'var(--cc-bg)' }} />
            bg
          </span>
          <span className="kp-theme-swatch-chip">
            <span className="kp-theme-swatch-dot" style={{ background: 'var(--cc-surface)' }} />
            surface
          </span>
          <span className="kp-theme-swatch-chip">
            <span className="kp-theme-swatch-dot" style={{ background: 'var(--cc-accent)' }} />
            accent
          </span>
          <span className="kp-theme-swatch-chip">
            <span className="kp-theme-swatch-dot" style={{ background: 'var(--cc-ok)' }} />
            ok
          </span>
          <span className="kp-theme-swatch-chip">
            <span className="kp-theme-swatch-dot" style={{ background: 'var(--cc-warn)' }} />
            warn
          </span>
          <span className="kp-theme-swatch-chip">
            <span className="kp-theme-swatch-dot" style={{ background: 'var(--cc-danger)' }} />
            danger
          </span>
        </div>
      </div>

      <div className="ag-theme-card-body">
        <div className="ag-theme-card-head">
          <div className="kp-theme-card-heading">
            <div className="ag-theme-card-name">{theme.name}</div>
            <div className="ag-theme-card-meta">
              {theme.mode === 'light' ? 'Light' : 'Dark'} · {theme.family} · {theme.inspiration}
            </div>
          </div>
          {active ? (
            <span className="kp-theme-active-badge cc-mono">
              <Check size={12} aria-hidden="true" />
              Active
            </span>
          ) : (
            <span className="kp-theme-apply-badge cc-mono">Apply</span>
          )}
        </div>
        <p className="ag-theme-card-tagline">{theme.tagline}</p>
        <div className="ag-theme-card-contrast cc-mono">
          Body {contrastRatioHex(theme.palette.text, theme.palette.bg).toFixed(1)}:1
        </div>
      </div>
    </button>
  );
}
