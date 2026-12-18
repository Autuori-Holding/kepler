import { useCallback, useEffect, useState, type ReactElement } from 'react';
import type { HandoffMessage, Project, Task } from '../../../../shared/commandCenter';
import { api } from '../apiClient';

interface HandoffsPanelProps {
  projects: Project[];
  projectFilter: string;
  tasks: Task[];
  onToast: (msg: string) => void;
}

export function HandoffsPanel({ projects, projectFilter, tasks, onToast }: HandoffsPanelProps): ReactElement {
  const [messages, setMessages] = useState<HandoffMessage[]>([]);
  const [unread, setUnread] = useState(0);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const ids = projectFilter !== 'all'
      ? [projectFilter]
      : projects.slice(0, 20).map((project) => project.id);
    if (ids.length === 0) {
      setMessages([]);
      setUnread(0);
      return;
    }
    try {
      const results = await Promise.all(ids.map((id) => api.getProjectMessages(id).catch(() => ({ messages: [], unreadCount: 0 }))));
      setMessages(results.flatMap((result) => result.messages));
      setUnread(results.reduce((sum, result) => sum + result.unreadCount, 0));
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to load handoffs');
    }
  }, [onToast, projectFilter, projects]);

  useEffect(() => {
    void load();
  }, [load]);

  async function markRead(message: HandoffMessage): Promise<void> {
    setBusyId(message.id);
    try {
      await api.markProjectMessageRead(message.projectId, message.id);
      await load();
      onToast('Handoff marked read');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to mark handoff read');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="cc-panel" style={{ marginTop: 12 }}>
      <div className="cc-panel-head">
        <h2 className="cc-panel-title">Handoffs ({unread} unread)</h2>
      </div>
      <div className="cc-panel-body">
        {messages.length === 0 ? (
          <div className="cc-empty">No handoffs on the selected project board yet.</div>
        ) : (
          <div className="k-list">
            {messages.map((message) => {
              const task = tasks.find((item) => item.id === message.taskId);
              const target = message.toSessionId ?? message.toAgentId ?? message.toRole ?? 'unassigned';
              return (
                <div key={message.id} className="k-list__row">
                  <div style={{ minWidth: 0 }}>
                    <strong>{message.subject}</strong>{' '}
                    <span className="cc-status">
                      <span className="cc-status-dot" aria-hidden="true" />
                      {message.readAt ? `read ${new Date(message.readAt).toLocaleString()}` : 'unread'}
                    </span>
                    <div className="cc-row-meta">
                      To {target}
                      {message.fromSessionId ? ` · from ${message.fromSessionId}` : ''}
                      {task ? ` · ${task.key}` : ''}
                    </div>
                    <div className="cc-row-meta">{message.body}</div>
                  </div>
                  {!message.readAt && (
                    <button type="button" className="cc-btn cc-btn-sm" disabled={busyId === message.id} onClick={() => void markRead(message)}>
                      Mark read
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
