// A quiet line while the connection to Kepler's server is down: in the sidebar's foot, or floating in the corner while
// the sidebar is hidden. Nothing is lost meanwhile: sends wait on this Mac and go once it's back, each saying so.
// Surfaces that haven't loaded yet show Offline in place of their skeleton after the same delay.
import { useEffect, useState, type ReactElement } from 'react';
import { loadState, offlineKey, type LoadState } from '../../shared/loadState';
import { I } from './icons';
import { useConnected } from './integrationsData';
import { useT } from '../../shared/i18n/react';
import { onThis } from './platform';

/** How long the connection has to be down before the line shows, so a blip never flashes it. */
const SHOW_AFTER_MS = 1500;

/** How long Try again reads "Trying…" after a click. */
const TRYING_MS = 1500;

/** When the connection went down, shared by every view that asks, so one opened later doesn't wait out the delay again. */
let downAt: number | null = null;

/** Whether Kepler's server has been out of reach for longer than a blip. */
export function useOffline(): boolean {
  const up = useConnected();
  const [down, setDown] = useState(() => !up && downAt !== null && Date.now() - downAt >= SHOW_AFTER_MS);
  useEffect(() => {
    if (up) {
      downAt = null;
      return setDown(false);
    }
    downAt ??= Date.now();
    const t = setTimeout(() => setDown(true), Math.max(0, downAt + SHOW_AFTER_MS - Date.now()));
    return () => clearTimeout(t);
  }, [up]);
  return down;
}

/** What a surface shows for data that is `ready` or not: itself, a skeleton, or Offline. */
export const useLoadState = (ready: boolean): LoadState => loadState(ready, useOffline());

export function ConnectionLine({ floating = false }: { floating?: boolean }): ReactElement | null {
  const shown = useOffline();
  const t = useT();
  const [offline, setOffline] = useState(() => !navigator.onLine);
  useEffect(() => {
    const read = () => setOffline(!navigator.onLine);
    window.addEventListener('online', read);
    window.addEventListener('offline', read);
    return () => {
      window.removeEventListener('online', read);
      window.removeEventListener('offline', read);
    };
  }, []);
  if (!shown) return null;
  return (
    <div className={`conn ${floating ? 'float' : ''}`} role="status" title={t(onThis('shell.conn.waits', 'shell.conn.waitsPc', 'shell.conn.waitsComputer'))}>
      <i aria-hidden="true" />
      {offline ? t('shell.conn.offline') : t('shell.conn.unreachable')}
    </div>
  );
}

/** Convex reconnects at once on the window's `online` event instead of waiting out its backoff (App.tsx). */
export function TryAgain({ className = 'btn' }: { className?: string }): ReactElement {
  const [trying, setTrying] = useState(false);
  const t = useT();
  useEffect(() => {
    if (!trying) return;
    const timer = setTimeout(() => setTrying(false), TRYING_MS);
    return () => clearTimeout(timer);
  }, [trying]);
  return (
    <button
      type="button"
      className={className}
      disabled={trying}
      onClick={() => {
        setTrying(true);
        window.dispatchEvent(new Event('online'));
      }}
    >
      {trying ? t('shell.conn.trying') : t('shell.conn.tryAgain')}
    </button>
  );
}

/** The one offline state every surface shows in place of what it couldn't load; `what` is what comes back, like "tasks". */
export function Offline({ what }: { what: string }): ReactElement {
  const t = useT();
  return (
    <div className="empty-state" role="status">
      <span className="es-ic off" aria-hidden="true">
        {I.cloudOff}
      </span>
      <b>{t('shell.conn.unreachable')}</b>
      <span>{t(offlineKey(what))}</span>
      <TryAgain />
    </div>
  );
}
