import type { ReactElement } from 'react';
import type { TaskStatus } from '../../../../shared/commandCenter';
import { attentionLabel, attentionMeta, taskAttention, taskStatusLabel, type AttentionState } from '../agentStatus';

interface GlyphProps {
  state: AttentionState;
  /** When set the glyph is announced with this label; otherwise it is decorative. */
  label?: string;
  className?: string;
}

/** The one status glyph of the app: a dot whose colour and motion carry the shared attention state. */
export function AttentionGlyph({ state, label, className = '' }: GlyphProps): ReactElement {
  return (
    <i
      className={`kp-state ${className}`.trim()}
      data-state={state}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      title={label}
    />
  );
}

interface BadgeProps {
  state: AttentionState;
  /** Distinct label, for example a task status such as "In review". */
  label?: string;
  detail?: string;
  className?: string;
}

/** Dot plus text, for rows, headers and detail drawers. */
export function AttentionBadge({ state, label, detail, className = '' }: BadgeProps): ReactElement {
  const text = label ?? attentionLabel(state);
  return (
    <span
      className={`kp-attention-badge ${className}`.trim()}
      data-state={state}
      title={detail ?? attentionMeta(state).hint}
    >
      <AttentionGlyph state={state} />
      <span>{text}</span>
    </span>
  );
}

interface TaskStatusProps {
  status: TaskStatus | string;
  showAttention?: boolean;
  className?: string;
}

/** A task keeps its own status name while borrowing the shared attention colour and glyph. */
export function TaskStatusBadge({ status, showAttention = false, className = '' }: TaskStatusProps): ReactElement {
  const attention = taskAttention(status);
  const label = taskStatusLabel(status);
  const text = showAttention && attention !== 'done' && attention !== 'working' ? `${label} · ${attentionLabel(attention)}` : label;
  return (
    <span
      className={`kp-attention-badge kp-task-status ${className}`.trim()}
      data-state={attention}
      data-task-status={status}
      title={`${label} · ${attentionMeta(attention).hint}`}
    >
      <AttentionGlyph state={attention} />
      <span>{text}</span>
    </span>
  );
}
