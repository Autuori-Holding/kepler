// The working indicator: v04 "bloom-build" of the petal loader studies. Each pink petal of Kepler's blossom grows out of
// the hub over its grey ghost, 0.22 s apart, the full flower holds, then the whole bloom lets go together. Mac (CSS
// keyframes in PetalLoader.css) and phone (Reanimated, on the UI thread) both draw it from this; `petalAt` is the
// v04 reference render's own timeline, ported as is.

/** Which working indicator Agents, Captains, local chats and Kepler Agent show. 'matrix' brings back the 3×3 grid. */
export const THINKING_LOADER: 'petal' | 'matrix' = 'petal';

/** The loop, in seconds. */
export const PETAL_LOOP = 2.4;
/** Where the five petals meet, on the 16×16 box: each lit petal scales about it. */
export const PETAL_HUB = [7.978, 8.296] as const;
/** The grey ghost's opacity under the lit petals while live, as the matrix's resting cells. */
export const PETAL_GHOST = 0.5;

/** Phases of the loop: each petal starts 0.09 after the last and grows over 0.2; the bloom holds to 0.66, gone by 0.9. */
const START = 0.09, GROW = 0.2, HOLD_END = 0.66, FADE_END = 0.9;

/** A CSS cubic-bezier(x1, y1, x2, y2) at x, solved like the reference render: Newton first, bisection if it misses. */
function bezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  'worklet';
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  let t = x;
  for (let i = 0; i < 8; i++) {
    const e = ((ax * t + bx) * t + cx) * t - x, d = (3 * ax * t + 2 * bx) * t + cx;
    if (Math.abs(e) < 1e-7 || Math.abs(d) < 1e-6) break;
    t -= e / d;
  }
  if (Math.abs(((ax * t + bx) * t + cx) * t - x) > 1e-6) {
    let lo = 0, hi = 1;
    t = x;
    for (let i = 0; i < 40; i++) {
      if (((ax * t + bx) * t + cx) * t < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
  }
  return ((ay * t + by) * t + cy) * t;
}

/**
 * Lit petal `i`'s opacity `a` and scale about the hub `s` at loop phase `p` (0..1, wrapped). It fades in on smoothstep
 * and grows on Kepler's --ease-enter, cubic-bezier(.23, 1, .32, 1); the release fades every petal on ease-in-out while it
 * swells 5%. `still` is reduced motion: the full bloom, held.
 */
export function petalAt(i: number, p: number, still = false): { a: number; s: number } {
  'worklet';
  if (still) return { a: 1, s: 1 };
  const q = ((p % 1) + 1) % 1, t = q - i * START;
  const release = q <= HOLD_END ? 1 : q >= FADE_END ? 0 : 1 - bezier(0.42, 0, 0.58, 1, (q - HOLD_END) / (FADE_END - HOLD_END));
  const r = Math.max(0, Math.min(1, t / (GROW * 0.6)));
  const a = Math.max(0, Math.min(r * r * (3 - 2 * r), release));
  return { a, s: 0.35 + 0.65 * bezier(0.23, 1, 0.32, 1, Math.max(0, Math.min(1, t / GROW))) + 0.05 * (1 - release) };
}
