import { useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { navigate, useRoute } from '../router';
import { Brand } from './Brand';
import { CommandPalette } from './CommandPalette';
import { BellIcon, BrainIcon, ConnectorsIcon, LogOutIcon, MenuIcon, MoonIcon, ProjectsIcon, SearchIcon, SunIcon } from './Icons';
import { PushPanel } from './PushPanel';

type Theme = 'kepler-dark' | 'kepler-light';

function initialTheme(): Theme {
  const stored = localStorage.getItem('kepler.theme');
  if (stored === 'kepler-dark' || stored === 'kepler-light') return stored;
  return 'kepler-dark';
}

export function Shell({ children }: { children: ReactNode }) {
  const { session, signOut } = useAuth();
  const route = useRoute();
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pushOpen, setPushOpen] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('kepler.theme', theme);
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', theme === 'kepler-dark' ? '#1e1e2e' : '#eff1f5');
  }, [theme]);

  useEffect(() => {
    setMenuOpen(false);
  }, [route]);

  const active = route.view === 'project' || route.view === 'run' ? 'projects' : route.view;
  const initials = session?.user.email.slice(0, 2).toUpperCase() ?? 'KP';

  return (
    <div className="k-shell">
      <button
        type="button"
        className={`k-scrim${menuOpen ? ' is-open' : ''}`}
        aria-label="Close navigation"
        onClick={() => setMenuOpen(false)}
      />
      <aside className={`k-sidebar${menuOpen ? ' is-open' : ''}`}>
        <div className="k-sidebar__head">
          <Brand />
        </div>

        <nav className="k-nav" aria-label="Main">
          <button
            type="button"
            className={`k-nav__item${active === 'projects' ? ' is-active' : ''}`}
            onClick={() => navigate('/projects')}
          >
            <ProjectsIcon size={17} />
            <span>Projects</span>
          </button>
          <button
            type="button"
            className={`k-nav__item${active === 'agents' ? ' is-active' : ''}`}
            onClick={() => navigate('/agents')}
          >
            <ProjectsIcon size={17} />
            <span>Agents</span>
          </button>
          <button
            type="button"
            className={`k-nav__item${active === 'connectors' ? ' is-active' : ''}`}
            onClick={() => navigate('/connectors')}
          >
            <ConnectorsIcon size={17} />
            <span>Connectors</span>
          </button>
          <button
            type="button"
            className={`k-nav__item${active === 'brain' ? ' is-active' : ''}`}
            onClick={() => navigate('/brain')}
          >
            <BrainIcon size={17} />
            <span>Brain</span>
            <span className="k-nav__tag">4 scopes</span>
          </button>
        </nav>

        <div className="k-sidebar__foot">
          <div className="k-user">
            <span className="k-avatar" aria-hidden>
              {initials}
            </span>
            <span className="k-user__meta">
              <span className="k-user__email" title={session?.user.email}>
                {session?.user.email}
              </span>
              <span className="k-user__org">
                {session?.organization.name} · {session?.role}
              </span>
            </span>
          </div>
          <button
            type="button"
            className="k-icon-button"
            aria-label="Sign out"
            title="Sign out"
            onClick={() => void signOut()}
          >
            <LogOutIcon size={16} />
          </button>
        </div>
      </aside>

      <div className="k-workspace">
        <header className="k-topbar">
          <button
            type="button"
            className="k-icon-button k-menu-button"
            aria-label="Open navigation"
            onClick={() => setMenuOpen(true)}
          >
            <MenuIcon size={18} />
          </button>
          <div className="k-topbar__title">
            <span className="k-topbar__eyebrow">Workspace</span>
            <span className="k-topbar__name">Workspace</span>
          </div>
          <div className="k-topbar__actions">
            <CommandPalette
              trigger={(open) => (
                <button type="button" className="k-palette-trigger" onClick={open} aria-label="Search (Ctrl+K)">
                  <SearchIcon size={15} />
                  <span className="k-palette-trigger__label">Search</span>
                  <kbd className="k-palette-trigger__keys">Ctrl K</kbd>
                </button>
              )}
            />
            <span className="k-live-dot" title="Connected to the local API" />
            <button
              type="button"
              className="k-icon-button"
              aria-label="Push notifications"
              title="Push notifications"
              onClick={() => setPushOpen(true)}
            >
              <BellIcon size={16} />
            </button>
            <button
              type="button"
              className="k-icon-button"
              aria-label={theme === 'kepler-dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'kepler-dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={() => setTheme(theme === 'kepler-dark' ? 'kepler-light' : 'kepler-dark')}
            >
              {theme === 'kepler-dark' ? <SunIcon size={16} /> : <MoonIcon size={16} />}
            </button>
          </div>
        </header>

        <main className="k-main" id="k-main" tabIndex={-1}>
          {children}
        </main>
      </div>
      {pushOpen && <PushPanel onClose={() => setPushOpen(false)} />}
    </div>
  );
}
