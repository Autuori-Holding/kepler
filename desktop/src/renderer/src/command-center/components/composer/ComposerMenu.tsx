// The composer's menus: a panel by the pill that opened it, and at most one flyout beside it. On a
// narrow window the flyout takes the panel's place, with a way back.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';

const GAP = 8;
const PANEL = 300;
const FLYOUT = 260;

export interface Flyout {
  title: string;
  content: ReactNode;
}

interface Props {
  anchor: HTMLElement;
  label: string;
  onClose: () => void;
  children: ReactNode;
  flyout?: Flyout | null;
  onCloseFlyout?: () => void;
}

export function ComposerMenu({ anchor, label, onClose, children, flyout, onCloseFlyout }: Props): ReactElement {
  const ref = useRef<HTMLDivElement | null>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  const [narrow, setNarrow] = useState(false);

  useLayoutEffect(() => {
    const place = (): void => {
      if (!anchor.isConnected) {
        onClose();
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const small = window.innerWidth < PANEL + FLYOUT + 4 * GAP;
      setNarrow(small);
      const width = small || !flyout ? Math.min(PANEL, window.innerWidth - 2 * GAP) : PANEL + FLYOUT + GAP;
      const left = Math.max(GAP, Math.min(rect.left, window.innerWidth - width - GAP));
      // Open towards the larger side of the pill.
      const above = rect.top > window.innerHeight - rect.bottom;
      setStyle({
        left,
        width,
        ...(above ? { bottom: window.innerHeight - rect.top + GAP } : { top: rect.bottom + GAP }),
        maxHeight: (above ? rect.top : window.innerHeight - rect.bottom) - 2 * GAP,
        alignItems: above ? 'flex-end' : 'flex-start',
      });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor, onClose, flyout]);

  useEffect(() => {
    const outside = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (!ref.current?.contains(target) && !anchor.contains(target)) onClose();
    };
    const keys = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        anchor.focus();
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input') ?? []);
      if (items.length === 0) return;
      event.preventDefault();
      const at = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'ArrowDown' ? at + 1 : at <= 0 ? items.length - 1 : at - 1;
      items[next % items.length]?.focus();
    };
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', keys, true);
    return () => {
      document.removeEventListener('mousedown', outside, true);
      document.removeEventListener('keydown', keys, true);
    };
  }, [anchor, onClose]);

  return createPortal(
    <div ref={ref} className="kp-cm" style={style}>
      {!(narrow && flyout) && (
        <div className="kp-cm-panel" role="menu" aria-label={label}>
          {children}
        </div>
      )}
      {flyout && (
        <div className="kp-cm-panel kp-cm-flyout" role="menu" aria-label={flyout.title}>
          {narrow ? (
            <button type="button" className="kp-cm-back" onClick={onCloseFlyout}>
              <ChevronLeft size={14} aria-hidden="true" /> {flyout.title}
            </button>
          ) : (
            <div className="kp-cm-head">{flyout.title}</div>
          )}
          {flyout.content}
        </div>
      )}
    </div>,
    document.body,
  );
}

interface ItemProps {
  icon?: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  detail?: ReactNode;
  checked?: boolean;
  submenu?: boolean;
  open?: boolean;
  disabled?: boolean;
  title?: string;
  onClick: () => void;
}

export function MenuItem({ icon, label, hint, detail, checked, submenu, open, disabled, title, onClick }: ItemProps): ReactElement {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={checked}
      aria-haspopup={submenu ? 'menu' : undefined}
      aria-expanded={submenu ? Boolean(open) : undefined}
      className={`kp-cm-item${open ? ' is-open' : ''}`}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {icon && <span className="kp-cm-icon">{icon}</span>}
      <span className="kp-cm-text">
        <span className="kp-cm-label">
          {label}
          {hint && <span className="kp-cm-hint">{hint}</span>}
        </span>
        {detail && <span className="kp-cm-detail">{detail}</span>}
      </span>
      {checked && <Check size={14} aria-hidden="true" className="kp-cm-end" />}
      {submenu && <ChevronRight size={14} aria-hidden="true" className="kp-cm-end" />}
    </button>
  );
}
