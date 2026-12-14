import { useEffect, useSyncExternalStore } from 'react';
import type { HerdrSession } from '../../../shared/commandCenter';
import { api } from './apiClient';
import { liveSessions } from './liveSessions';

const POLL_MS = 3000;
// Every so often the server also asks Herdr which terminals still exist: closed ones drop off the list.
const RECONCILE_EVERY = 10;

// One timer for every screen that shows who is working.
let sessions: HerdrSession[] = [];
let signature = '';
let reads = 0;
let timer: number | undefined;
const listeners = new Set<() => void>();

function publish(next: HerdrSession[]): void {
  const changed = next.map((s) => `${s.id}:${s.state}:${s.lastActivityAt ?? ''}:${s.terminalBuffer?.length ?? 0}`).join('|');
  if (changed === signature) return;
  signature = changed;
  sessions = next;
  listeners.forEach((listener) => listener());
}

async function read(): Promise<void> {
  if (document.hidden) return;
  if (reads++ % RECONCILE_EVERY === 0) await api.reconcileHerdrSessions().catch(() => undefined);
  await api
    .getHerdrStatus()
    .then((next) => publish(liveSessions(next.sessions)))
    .catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

/** The terminal sessions that are open now, kept fresh while anything on screen shows them. */
export function useLiveSessions(): HerdrSession[] {
  const value = useSyncExternalStore(subscribe, () => sessions);
  useEffect(() => {
    if (timer !== undefined) return;
    void read();
    timer = window.setInterval(() => void read(), POLL_MS);
  }, []);
  return value;
}

/** Drops a session at once, before the next read confirms it is gone. */
export function forgetSession(id: string): void {
  publish(sessions.filter((s) => s.id !== id));
}

// Choosing a worker in the sidebar opens it on the Agents screen, mounted or not.
const OPEN_EVENT = 'kepler:open-session';
let wanted: string | null = null;

export function askToOpenSession(id: string): void {
  wanted = id;
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function useOpenSessionRequest(open: (id: string) => void): void {
  useEffect(() => {
    const take = (): void => {
      if (wanted) open(wanted);
      wanted = null;
    };
    take();
    window.addEventListener(OPEN_EVENT, take);
    return () => window.removeEventListener(OPEN_EVENT, take);
  }, [open]);
}
