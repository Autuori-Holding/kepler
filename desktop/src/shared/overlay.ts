// What only this repo's own build carries: the values in Kepler/private/overlay.ts. The open-source export leaves
// private/ out, so a public build runs without them and each consumer falls back to a neutral default. The Mac app, the phone app and
// Convex resolve `@private/overlay` to that file when it exists and to noOverlay.ts when it doesn't.
import values from '@private/overlay';

export interface Overlay {
  /** The repo a bare #123 or commit SHA in agent text links to (see refs.ts). Without it they stay plain text. */
  homeRepo?: string;
  /**
   * The Captain a Kepler Agent hand-off goes to when you name none that Kepler lists by that name; it routes the brief to
   * whoever owns the work. Without it, a hand-off goes only to a Captain named in the request.
   */
  handoff?: { router: string };
}

export const overlay: Overlay = values;
