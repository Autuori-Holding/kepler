import type { ReactElement } from 'react';
import { Paperclip, X } from 'lucide-react';
import { isPicture } from '../attachmentFiles';

interface Shown {
  name: string;
  mimeType?: string;
  dataBase64?: string;
}

/** One attachment: a picture shows itself, any other file shows its name. */
export function AttachmentChip({ attachment, onRemove, large = false }: { attachment: Shown; onRemove?: () => void; large?: boolean }): ReactElement {
  const picture = isPicture(attachment.mimeType ?? '') && attachment.dataBase64;
  return (
    <span className={`kp-ag-attach-chip${picture ? ' has-thumb' : ''}${large ? ' is-large' : ''}`}>
      {picture ? (
        <img src={`data:${attachment.mimeType};base64,${attachment.dataBase64}`} alt={attachment.name} className="kp-ag-attach-thumb" />
      ) : (
        <>
          <Paperclip size={12} aria-hidden="true" />
          <span className="kp-ag-truncate" style={{ maxWidth: 150 }}>{attachment.name}</span>
        </>
      )}
      {onRemove && (
        <button type="button" className="kp-ag-attach-remove" aria-label={`Remove ${attachment.name}`} onClick={onRemove}>
          <X size={12} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
