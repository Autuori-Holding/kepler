import type { KeplerBridge } from '../shared/bridge';

declare global {
  interface Window {
    /** Present in Electron; absent when the renderer runs in a plain browser. */
    kepler?: KeplerBridge;
  }
}

export {};
