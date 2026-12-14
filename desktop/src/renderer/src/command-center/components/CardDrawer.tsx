// One card of the board: everything about it is edited, split into sub-cards or deleted here.
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { Trash2, Unlink, X } from 'lucide-react';
import type { Agent, Task, TaskPriority, TaskStatus } from '../../../../shared/commandCenter';
import { BOARD_COLUMNS } from '../hyperBoard';

export type CardPatch = Partial<Pick<Task, 'title' | 'description' | 'status' | 'priority' | 'assigneeAgentId' | 'dueDate' | 'dependencyTaskIds'>>;

const PRIORITIES: readonly TaskPriority[] = ['low', 'medium', 'high', 'critical'];

interface Props {
  task: Task;
  tasks: Task[];
  agents: Agent[];
  projectName: string;
  age: (from: string) => string;
  onUpdate: (taskId: string, patch: CardPatch) => Promise<void>;
  onDelete: (taskId: string) => Promise<void>;
  onSplit: (parent: Task, title: string) => Promise<void>;
  onOpen: (taskId: string) => void;
  onClose: () => void;
}

export function CardDrawer({ task, tasks, agents, projectName, age, onUpdate, onDelete, onSplit, onOpen, onClose }: Props): ReactElement {
  const [title, setTitle] = useState(task.title);
  const [description, setDescription] = useState(task.description);
  const [sub, setSub] = useState('');
  const [sure, setSure] = useState(false);
  const [error, setError] = useState('');

  // Only another card resets what is being typed: a refresh of the same one must not.
  useEffect(() => {
    setTitle(task.title);
    setDescription(task.description);
    setSub('');
    setSure(false);
    setError('');
  }, [task.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const attempt = (work: Promise<void>): void => {
    setError('');
    work.catch((e: unknown) => setError(e instanceof Error ? e.message : 'The change was not saved.'));
  };
  const save = (patch: CardPatch): void => attempt(onUpdate(task.id, patch));
  const saveTitle = (): void => {
    if (title.trim().length < 2) setTitle(task.title);
    else if (title.trim() !== task.title) save({ title: title.trim() });
  };
  const children = task.dependencyTaskIds.flatMap((id) => tasks.find((t) => t.id === id) ?? []);
  const split = (e: FormEvent): void => {
    e.preventDefault();
    if (sub.trim().length < 2) return;
    attempt(onSplit(task, sub.trim()));
    setSub('');
  };

  return (
    <aside className="kp-hb-detail" aria-label={`${task.key} details`} onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <header>
        <span className="kp-hb-key">{task.key}</span>
        <span className="kp-hb-tag">{projectName}</span>
        <button type="button" aria-label="Close details" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </header>
      {error && <p className="kp-hb-note is-bad" role="alert">{error}</p>}
      <input
        className="cc-input"
        aria-label="Title"
        maxLength={200}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        onBlur={saveTitle}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
      <textarea
        className="cc-textarea"
        aria-label="Description"
        placeholder="What has to be done, and how to tell it is done."
        rows={5}
        maxLength={4000}
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        onBlur={() => description !== task.description && save({ description })}
      />
      <div className="kp-hb-fields">
        <label>
          Status
          <select className="cc-input" value={task.status} onChange={(e) => save({ status: e.target.value as TaskStatus })}>
            {BOARD_COLUMNS.map((column) => (
              <option key={column.status} value={column.status}>{column.label}</option>
            ))}
          </select>
        </label>
        <label>
          Priority
          <select className="cc-input" value={task.priority} onChange={(e) => save({ priority: e.target.value as TaskPriority })}>
            {PRIORITIES.map((priority) => (
              <option key={priority} value={priority}>{priority}</option>
            ))}
          </select>
        </label>
        <label>
          Agent
          <select className="cc-input" value={task.assigneeAgentId ?? ''} onChange={(e) => save({ assigneeAgentId: e.target.value })}>
            <option value="">Nobody</option>
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>{agent.name}</option>
            ))}
          </select>
        </label>
        <label>
          Due
          <input className="cc-input" type="date" value={task.dueDate?.slice(0, 10) ?? ''} onChange={(e) => save({ dueDate: e.target.value })} />
        </label>
      </div>
      {task.blockedReason && <p className="kp-hb-note is-bad">{task.blockedReason}</p>}

      <h4>Sub-cards {children.length > 0 && `${children.filter((c) => c.status === 'done').length}/${children.length}`}</h4>
      <ul className="kp-hb-subs">
        {children.map((child) => (
          <li key={child.id} className={child.status === 'done' ? 'is-done' : ''}>
            <button type="button" onClick={() => onOpen(child.id)}>
              <b>{child.key}</b> {child.title}
            </button>
            <button
              type="button"
              aria-label={`Unlink ${child.key}`}
              title="Unlink"
              onClick={() => save({ dependencyTaskIds: task.dependencyTaskIds.filter((id) => id !== child.id) })}
            >
              <Unlink size={13} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <form className="kp-hb-add" onSubmit={split}>
        <input className="cc-input" aria-label="New sub-card title" placeholder="Add a sub-card" value={sub} onChange={(e) => setSub(e.target.value)} />
      </form>

      <h4>History</h4>
      <ol>
        {[...task.events].reverse().map((event) => (
          <li key={event.id}>
            <span>{event.summary}</span>
            <small>{event.actor} · {age(event.timestamp)} ago</small>
          </li>
        ))}
      </ol>
      <button
        type="button"
        className="kp-hb-btn kp-hb-delete"
        onClick={() => (sure ? attempt(onDelete(task.id).then(onClose)) : setSure(true))}
        onBlur={() => setSure(false)}
      >
        <Trash2 size={14} aria-hidden="true" /> {sure ? `Delete ${task.key} for good?` : 'Delete card'}
      </button>
    </aside>
  );
}
