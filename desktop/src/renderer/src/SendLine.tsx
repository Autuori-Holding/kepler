// The quiet line under a message of yours that isn't settled: "Sending…" (only once it has taken a moment), "Waiting
// for connection…" while it's kept on this device, or why it didn't go with Retry, Edit and (Ask Kepler) Remove. A sent
// message needs no line.
import type { ReactElement } from 'react';
import { sendLine, waitingLine, type SendStatus } from '../../shared/outbox';
import { useT } from '../../shared/i18n/react';

export function SendLine({ send }: { send?: SendStatus }): ReactElement | null {
  const t = useT();
  if (!send || send.state === 'sent') return null;
  if (send.state === 'sending') return <div className="send-line" role="status">{t('agents.canvas.sending')}</div>;
  if (send.state === 'queued') return <div className="send-line" role="status">{t('agents.status.queued')}</div>;
  if (send.state === 'waiting') return <div className="send-line" role="status">{waitingLine()}</div>;
  return (
    <div className="send-line failed" role="alert">
      <span>{sendLine(send, 0)}</span>
      {send.retry ? <button type="button" onClick={send.retry}>{t('agents.model.retry')}</button> : null}
      {send.edit ? <button type="button" onClick={send.edit}>{t('agents.change.edit')}</button> : null}
      {send.remove ? <button type="button" onClick={send.remove}>{t('settings.remove')}</button> : null}
    </div>
  );
}
