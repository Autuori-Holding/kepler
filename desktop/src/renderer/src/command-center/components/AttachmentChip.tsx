import { useEffect, useState, type ReactElement } from 'react';
import { Paperclip, X } from 'lucide-react';
import { isPicture } from '../attachmentFiles';

interface Shown {
  name: string;
  mimeType?: string;
  dataBase64?: string;
  /** A picture kept on the server with an earlier message: fetched, not carried. */
  url?: string;
}

/** The address of a picture kept on the server, or `null` while it loads or when it cannot be shown. */
function useKeptPicture(url: string | undefined): string | null {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!url) return undefined;
    let cancelled = false;
    let made: string | null = null;
    void import('../keptPicture').then((module) => module.fetchPictureUrl(url)).then((address) => {
      if (cancelled) {
        if (address) URL.revokeObjectURL(address);
        return;
      }
      made = address;
      setShown(address);
    });
    return () => {
      cancelled = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url]);
  return shown;
}

/** One attachment: a picture shows itself, any other file shows its name. */
export function AttachmentChip({ attachment, onRemove, large = false }: { attachment: Shown; onRemove?: () => void; large?: boolean }): ReactElement {
  const isImage = isPicture(attachment.mimeType ?? '');
  const kept = useKeptPicture(isImage && !attachment.dataBase64 ? attachment.url : undefined);
  const source = isImage ? (attachment.dataBase64 ? `data:${attachment.mimeType};base64,${attachment.dataBase64}` : kept) : null;
  return (
    <span className={`kp-ag-attach-chip${source ? ' has-thumb' : ''}${large ? ' is-large' : ''}`}>
      {source ? (
        <img src={source} alt={attachment.name} className="kp-ag-attach-thumb" />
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
