import { KeplerLockup, KeplerMark } from './BrandMark';

export function Brand({ compact = false, width = 120 }: { compact?: boolean; width?: number }) {
  return (
    <div className={`k-brand${compact ? ' k-brand--compact' : ''}`}>
      {compact ? <KeplerMark size={30} /> : <KeplerLockup width={width} />}
    </div>
  );
}
