// Kepler brand assets: the reduced mark from brand/kepler-mark-small.svg and the supplied wordmark.
// The detailed lattice mark is unreadable below 192 px, so interface surfaces use the reduced one.
// Gradient ids are made per instance, since the same page draws the mark more than once.
import { useId, type ReactElement } from 'react';

function MarkShapes({ uid }: { uid: string }): ReactElement {
  return (
    <>
      <defs>
        <linearGradient id={`${uid}g`} x1="12%" y1="12%" x2="88%" y2="88%">
          <stop offset="0" stopColor="#38bdf8" />
          <stop offset=".5" stopColor="#818cf8" />
          <stop offset="1" stopColor="#c084fc" />
        </linearGradient>
        <linearGradient id={`${uid}s`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fef08a" />
          <stop offset="1" stopColor="#f59e0b" />
        </linearGradient>
        <mask id={`${uid}m`} maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
          <rect width="512" height="512" fill="#fff" />
          <circle cx="256" cy="256" r="136" fill="#000" />
        </mask>
      </defs>
      <g transform="rotate(-28 256 256)" fill="none" stroke={`url(#${uid}g)`} strokeLinecap="round" strokeWidth="22">
        <path mask={`url(#${uid}m)`} d="M41 256A215 78 0 0 1 471 256" />
      </g>
      <circle cx="256" cy="256" r="118" fill="none" stroke={`url(#${uid}g)`} strokeWidth="26" />
      <path fill={`url(#${uid}s)`} d="M256 176 276 236 336 256 276 276 256 336 236 276 176 256 236 236Z" />
      <g transform="rotate(-28 256 256)" fill="none" stroke={`url(#${uid}g)`} strokeLinecap="round" strokeWidth="22">
        <path d="M471 256A215 78 0 0 1 41 256" />
      </g>
      <circle cx="82" cy="152" r="22" fill="#38bdf8" />
      <circle cx="436" cy="360" r="22" fill="#c084fc" />
    </>
  );
}

const useUid = (): string => `km${useId().replace(/[^a-zA-Z0-9]/g, '')}`;

export function KeplerMark({ size = 32, className }: { size?: number; className?: string }): ReactElement {
  const uid = useUid();
  return (
    <svg
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className={className}
      role="img"
      aria-label="Kepler"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <MarkShapes uid={uid} />
    </svg>
  );
}

export function KeplerWordmark({ width = 147, className }: { width?: number; className?: string }): ReactElement {
  return (
    <svg
      viewBox="0 0 561 80"
      width={width}
      height={Math.round((width * 80) / 561)}
      className={className}
      role="img"
      aria-label="Kepler"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <g transform="translate(0,80) scale(0.1,-0.1)" fill="currentColor" stroke="none">
        <path d="M0 400 l0 -400 80 0 80 0 0 93 0 93 75 74 76 75 7 -11 7 -12 144 -156 144 -156 104 0 103 0 0 6 0 7 -73 76 -74 76 -121 130 -122 130 0 6 0 7 190 181 189 181 -108 0 -109 0 -216 -211 -216 -211 0 211 0 211 -80 0 -80 0 0 -400z" />
        <path d="M1000 730 l0 -70 345 0 345 0 0 4 0 4 25 66 25 66 -370 0 -370 0 0 -70z" />
        <path d="M1971 743 l32 -58 10 -12 9 -13 227 0 226 0 35 -18 35 -17 18 -35 18 -35 -5 -42 -6 -43 -12 -20 -13 -20 -31 -15 -32 -15 -260 0 -259 0 -7 -60 -7 -60 2 -127 1 -127 5 -13 5 -13 74 0 74 0 0 124 0 124 213 4 212 3 57 28 58 28 30 37 30 36 16 49 16 49 -4 67 -3 67 -26 50 -25 49 -48 32 -47 32 -37 11 -37 10 -288 0 -288 0 32 -57z" />
        <path d="M2950 445 l0 -356 16 -30 15 -31 34 -14 34 -14 296 0 295 0 0 75 0 75 -270 0 -270 0 0 325 0 325 -75 0 -75 0 0 -355z" />
        <path d="M3840 730 l0 -70 343 0 344 0 27 63 26 62 0 8 0 7 -370 0 -370 0 0 -70z" />
        <path d="M4790 794 l0 -5 38 -64 37 -65 230 0 230 0 35 -18 35 -17 18 -35 18 -35 -6 -38 -5 -38 -13 -19 -12 -20 -30 -14 -30 -14 -262 -3 -261 -3 -6 -29 -6 -29 0 -174 0 -174 80 0 80 0 0 130 0 130 123 0 122 0 100 -130 100 -130 103 0 103 0 -68 81 -68 82 -47 55 -46 56 34 12 35 12 39 26 39 26 28 47 28 48 0 90 0 90 -22 42 -22 41 -38 31 -38 32 -49 14 -50 15 -288 0 -288 0 0 -6z" />
        <path d="M1017 472 l-17 -3 0 -187 0 -187 13 -25 12 -24 34 -23 34 -23 319 0 319 0 -3 72 -3 73 -282 3 -283 2 0 95 0 95 250 0 250 0 0 68 0 67 -313 0 -313 0 -17 -3z" />
        <path d="M4043 473 l-203 -3 0 -188 0 -187 20 -33 20 -33 35 -15 34 -14 311 0 310 0 0 75 0 75 -285 0 -285 0 0 95 0 95 255 0 255 0 0 65 0 65 -97 1 -98 0 -35 2 -35 2 -202 -2z" />
      </g>
    </svg>
  );
}

/** Mark and wordmark on one baseline, 225 by 64 units. */
export function KeplerLockup({ width = 225, className }: { width?: number; className?: string }): ReactElement {
  const uid = useUid();
  return (
    <svg
      viewBox="0 0 225 64"
      width={width}
      height={Math.round((width * 64) / 225)}
      className={className}
      role="img"
      aria-label="Kepler"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <svg viewBox="0 0 512 512" width="64" height="64">
        <MarkShapes uid={uid} />
      </svg>
      <g transform="translate(78 21.5) scale(0.2625)">
        <g transform="translate(0,80) scale(0.1,-0.1)" fill="currentColor" stroke="none">
          <path d="M0 400 l0 -400 80 0 80 0 0 93 0 93 75 74 76 75 7 -11 7 -12 144 -156 144 -156 104 0 103 0 0 6 0 7 -73 76 -74 76 -121 130 -122 130 0 6 0 7 190 181 189 181 -108 0 -109 0 -216 -211 -216 -211 0 211 0 211 -80 0 -80 0 0 -400z" />
          <path d="M1000 730 l0 -70 345 0 345 0 0 4 0 4 25 66 25 66 -370 0 -370 0 0 -70z" />
          <path d="M1971 743 l32 -58 10 -12 9 -13 227 0 226 0 35 -18 35 -17 18 -35 18 -35 -5 -42 -6 -43 -12 -20 -13 -20 -31 -15 -32 -15 -260 0 -259 0 -7 -60 -7 -60 2 -127 1 -127 5 -13 5 -13 74 0 74 0 0 124 0 124 213 4 212 3 57 28 58 28 30 37 30 36 16 49 16 49 -4 67 -3 67 -26 50 -25 49 -48 32 -47 32 -37 11 -37 10 -288 0 -288 0 32 -57z" />
          <path d="M2950 445 l0 -356 16 -30 15 -31 34 -14 34 -14 296 0 295 0 0 75 0 75 -270 0 -270 0 0 325 0 325 -75 0 -75 0 0 -355z" />
          <path d="M3840 730 l0 -70 343 0 344 0 27 63 26 62 0 8 0 7 -370 0 -370 0 0 -70z" />
          <path d="M4790 794 l0 -5 38 -64 37 -65 230 0 230 0 35 -18 35 -17 18 -35 18 -35 -6 -38 -5 -38 -13 -19 -12 -20 -30 -14 -30 -14 -262 -3 -261 -3 -6 -29 -6 -29 0 -174 0 -174 80 0 80 0 0 130 0 130 123 0 122 0 100 -130 100 -130 103 0 103 0 -68 81 -68 82 -47 55 -46 56 34 12 35 12 39 26 39 26 28 47 28 48 0 90 0 90 -22 42 -22 41 -38 31 -38 32 -49 14 -50 15 -288 0 -288 0 0 -6z" />
          <path d="M1017 472 l-17 -3 0 -187 0 -187 13 -25 12 -24 34 -23 34 -23 319 0 319 0 -3 72 -3 73 -282 3 -283 2 0 95 0 95 250 0 250 0 0 68 0 67 -313 0 -313 0 -17 -3z" />
          <path d="M4043 473 l-203 -3 0 -188 0 -187 20 -33 20 -33 35 -15 34 -14 311 0 310 0 0 75 0 75 -285 0 -285 0 0 95 0 95 255 0 255 0 0 65 0 65 -97 1 -98 0 -35 2 -35 2 -202 -2z" />
        </g>
      </g>
    </svg>
  );
}

export function KeplerMarkSmall({ size = 18, className }: { size?: number; className?: string }): ReactElement {
  return <KeplerMark size={size} className={className} />;
}
