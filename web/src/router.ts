import { useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';

export type Route =
  | { view: 'projects' }
  | { view: 'project'; projectId: string }
  | { view: 'run'; runId: string }
  | { view: 'orchestrator'; runId: string }
  | { view: 'agents' }
  | { view: 'connectors' }
  | { view: 'brain' }
  | { view: 'notFound' };

const listeners = new Set<() => void>();
let attached = false;

function notifyAll(): void {
  for (const listener of listeners) listener();
}

/** One hashchange listener for every `useRoute` caller, so a route change starts one view
 * transition (several would cancel each other). Browsers without the API, and readers who
 * asked for reduced motion, get the plain synchronous update. */
function onHashChange(): void {
  const animate =
    typeof document.startViewTransition === 'function' &&
    !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!animate) {
    flushSync(notifyAll);
    document.getElementById('k-main')?.focus({ preventScroll: true });
    return;
  }
  const transition = document.startViewTransition(() => {
    flushSync(notifyAll);
  });
  // The old view is gone: move focus to the new one so keyboard and screen reader users keep context.
  void transition.finished.finally(() => {
    document.getElementById('k-main')?.focus({ preventScroll: true });
  });
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  if (!attached) {
    window.addEventListener('hashchange', onHashChange);
    attached = true;
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) {
      window.removeEventListener('hashchange', onHashChange);
      attached = false;
    }
  };
}

function getSnapshot(): string {
  return window.location.hash;
}

function parse(hash: string): Route {
  const path = hash.replace(/^#\/?/, '');
  const parts = path.split('/').filter(Boolean);

  if (parts.length === 0 || parts[0] === 'projects') {
    if (parts[1]) return { view: 'project', projectId: parts[1] };
    return { view: 'projects' };
  }
  if (parts[0] === 'runs' && parts[1]) {
    if (parts[2] === 'orchestrator') return { view: 'orchestrator', runId: parts[1] };
    return { view: 'run', runId: parts[1] };
  }
  if (parts[0] === 'agents') {
    return { view: 'agents' };
  }
  if (parts[0] === 'connectors') {
    return { view: 'connectors' };
  }
  if (parts[0] === 'brain') {
    return { view: 'brain' };
  }
  return { view: 'notFound' };
}

export function useRoute(): Route {
  return parse(useSyncExternalStore(subscribe, getSnapshot, () => ''));
}

export function navigate(path: string): void {
  const next = path.startsWith('#') ? path : `#${path.startsWith('/') ? path : `/${path}`}`;
  if (window.location.hash === next) return;
  window.location.hash = next;
}

export function projectPath(projectId: string): string {
  return `/projects/${projectId}`;
}

export function runPath(runId: string): string {
  return `/runs/${runId}`;
}

export function orchestratorPath(runId: string): string {
  return `/runs/${runId}/orchestrator`;
}
