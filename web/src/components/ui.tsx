import type { ReactNode } from 'react';
import { AlertIcon } from './Icons';
import { KeplerMark } from './BrandMark';

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="k-page-head">
      <div>
        {eyebrow && <p className="k-eyebrow">{eyebrow}</p>}
        <h1 className="k-title">{title}</h1>
        {description && <p className="k-description">{description}</p>}
      </div>
      {actions && <div className="k-page-actions">{actions}</div>}
    </header>
  );
}

export function Panel({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <section className={`k-panel ${className}`.trim()}>{children}</section>;
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="k-empty">
      <div className="k-empty__mark" aria-hidden>
        <KeplerMark size={34} />
      </div>
      <h2 className="k-empty__title">{title}</h2>
      <p className="k-empty__text">{description}</p>
      {action && <div className="k-empty__action">{action}</div>}
    </div>
  );
}

export function ErrorNotice({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="k-error" role="alert">
      <AlertIcon size={18} />
      <div>
        <p className="k-error__title">Something went wrong</p>
        <p className="k-error__text">{message}</p>
      </div>
      {onRetry && (
        <button type="button" className="k-button k-button--ghost" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function LoadingLine({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="k-loading" role="status" aria-live="polite">
      <span className="k-loading__dot" />
      <span>{label}</span>
    </div>
  );
}

/** Placeholder cards with the shape of a project card, so the page does not jump when data lands. */
export function SkeletonCards({ count = 6 }: { count?: number }) {
  return (
    <div className="k-card-grid" aria-hidden>
      {Array.from({ length: count }, (_, index) => (
        <div className="k-skeleton-card" key={index}>
          <span className="k-skeleton k-skeleton--mark" />
          <span className="k-skeleton-card__lines">
            <span className="k-skeleton k-skeleton--line" />
            <span className="k-skeleton k-skeleton--line k-skeleton--short" />
          </span>
        </div>
      ))}
    </div>
  );
}

export function StatusPill({ status }: { status: string }) {
  const normalized = status.toLowerCase();
  return <span className={`k-status k-status--${normalized}`}>{status.replaceAll('_', ' ')}</span>;
}

export function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(value));
}

export function formatRelative(value: string): string {
  const date = new Date(value);
  const diff = Date.now() - date.getTime();
  const minutes = Math.round(diff / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatDate(value);
}
