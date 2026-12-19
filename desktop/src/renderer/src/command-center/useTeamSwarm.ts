import { useEffect, useState } from 'react';
import { api } from './apiClient';
import { readTeamSwarm, type TeamSwarmView } from './teamSwarm';

const REFRESH_MS = 5000;

/**
 * TeamSwarm's noticeboard while the panel is showing it. It asks at once, then every few seconds
 * while the page is visible, and gives null when the server has no TeamSwarm or cannot reach it:
 * the panel then shows nothing about it.
 */
export function useTeamSwarm(enabled: boolean): TeamSwarmView | null {
  const [view, setView] = useState<TeamSwarmView | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: number | undefined;
    const load = async (): Promise<void> => {
      if (document.visibilityState === 'visible') {
        try {
          const answer = await api.getTeamSwarmState();
          if (active) setView(readTeamSwarm(answer));
        } catch {
          if (active) setView(null);
        }
      }
      if (active) timer = window.setTimeout(() => void load(), REFRESH_MS);
    };
    void load();
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [enabled]);

  return enabled ? view : null;
}
