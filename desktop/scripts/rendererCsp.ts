// The renderer's Content-Security-Policy in index.html (%KEPLER_CSP%). `vite` and `electron-vite dev` write the development
// policy into its meta tag (src/main/csp.ts). A build drops the tag: the packaged app's policy names the deployment it is
// on, which only the main process knows, so app://kepler sends it as a header (src/main/appProtocol.ts).
import type { Plugin } from 'vite';
import { rendererCsp } from '../src/main/csp';

const META = /\s*<meta http-equiv="Content-Security-Policy" content="%KEPLER_CSP%" \/>/;

/** Fills in index.html's CSP for the development server, and takes it out of a build. */
export function rendererCspPlugin(): Plugin {
  let dev = false;
  return {
    name: 'kepler-csp',
    configResolved(config) {
      dev = config.command === 'serve';
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        if (!META.test(html)) throw new Error('index.html has no %KEPLER_CSP% meta tag for its Content-Security-Policy');
        return dev ? html.replace('%KEPLER_CSP%', rendererCsp('', { dev: true })) : html.replace(META, '');
      },
    },
  };
}
