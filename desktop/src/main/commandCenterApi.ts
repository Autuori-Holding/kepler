import { canReplaceLauncherAppImage } from './verifiedAppImageUpdate';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, BrowserWindow } from 'electron';
import {
  COMMAND_CENTER_API_PREFIX,
  COMMAND_CENTER_DESKTOP_HEADER,
  COMMAND_CENTER_STREAM_CHANNEL,
  COMMAND_CENTER_STREAM_EVENT,
  COMMAND_CENTER_STREAM_CANCEL,
} from '../shared/commandCenterDesktop';
import { ipcHandle, ipcOn } from './guard';
import { workspaceEncryptionKey } from './workspaceKey';
import { controlPlaneAuthOrigin, isAuthPath, isStorePath, isTasksOrRoutinesPath } from './controlPlaneCredential';

const supportedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/** The fields both the plain request and the stream handler accept, checked once. */
function parseRequest(input: unknown): { path: string; method: string; authorization: string | null; body?: string } {
  if (!input || typeof input !== 'object') throw new Error('Invalid API request');
  const { path, method: verb, authorization, body } = input as Record<string, unknown>;
  if (typeof path !== 'string' || path.length > 8192 || !path.startsWith('/') ||
      typeof verb !== 'string' || !supportedMethods.has(verb) ||
      (authorization !== null && (typeof authorization !== 'string' || !/^Bearer [\w.-]{1,2048}$/.test(authorization))) ||
      (body !== undefined && (typeof body !== 'string' || Buffer.byteLength(body) > 1024 * 1024 || verb === 'GET'))) {
    throw new Error('Invalid API request');
  }
  return { path, method: verb, authorization, body };
}

export function registerCommandCenterApi(isMain: (window: BrowserWindow | null) => boolean): void {
  let backend: Promise<{ origin: string; credential: string }> | undefined;
  /** The streams still running, so a window that goes away stops the model instead of leaving it writing. */
  const streams = new Map<string, AbortController>();

  function startBackend() {
    const credential = randomBytes(32).toString('hex');
    const stateFile = process.env.AUTCIR_STATE_FILE || join(app.getPath('userData'), 'command-center.json');
    const worker = new Worker(join(__dirname, 'commandCenterWorker.js'), {
      workerData: { stateFile, credential, version: app.getVersion(), autoInstallSupported: canReplaceLauncherAppImage(), encryptionKey: workspaceEncryptionKey(stateFile) },
      env: Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'AUTCIR_ENCRYPTION_KEY')),
    });
    const close = () => { void worker.terminate(); };
    app.once('will-quit', close);
    return new Promise<{ origin: string; credential: string }>((resolve, reject) => {
      worker.once('message', ({ port }: { port: number }) => resolve({ origin: `http://127.0.0.1:${port}`, credential }));
      worker.once('error', reject);
      worker.once('exit', (code) => {
        app.removeListener('will-quit', close);
        backend = undefined;
        reject(new Error(`The desktop workspace backend exited (${code}).`));
      });
    });
  }

  ipcHandle('command-center:request', async ({ sender }, input: unknown) => {
    if (!isMain(BrowserWindow.fromWebContents(sender))) throw new Error('The Command Center is available in the main window.');
    const { path, method, authorization, body } = parseRequest(input);

    // Sign-in belongs to the Rust control plane (R2): with one configured, auth paths go
    // straight there, and the Node side accepts the resulting token through its Rust
    // identity fallback. Without one, the worker's own auth answers as before. Task
    // cards and routines (R4c) take the same road: Rust owns them when configured.
    const rustOrigin = controlPlaneAuthOrigin(process.env);
    if (rustOrigin && (isAuthPath(path) || isTasksOrRoutinesPath(path) || isStorePath(path))) {
      const target = new URL(COMMAND_CENTER_API_PREFIX + path, rustOrigin);
      const headers = new Headers();
      if (authorization) headers.set('Authorization', authorization);
      if (body !== undefined) headers.set('Content-Type', 'application/json');
      const response = await fetch(target, { method, headers, body, redirect: 'error' });
      return { status: response.status, text: await response.text() };
    }

    backend ??= startBackend();
    const { origin, credential } = await backend;
    const target = new URL(COMMAND_CENTER_API_PREFIX + path, origin);
    if (!target.pathname.startsWith(COMMAND_CENTER_API_PREFIX + '/')) throw new Error('Invalid API route');
    const headers = new Headers({ [COMMAND_CENTER_DESKTOP_HEADER]: credential });
    if (authorization) headers.set('Authorization', authorization);
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    const response = await fetch(target, { method, headers, body, redirect: 'error' });
    return { status: response.status, text: await response.text() };
  });

  /**
   * The stream the plain path would buffer: the answer arrives as server-sent events, and waiting for
   * `response.text()` means the whole answer lands at once, after the model has finished. Here each chunk
   * is forwarded to the window while the invoke is still pending, so the answer is drawn as it is written.
   * A non-200 answer is a plain JSON error, forwarded the same way for the caller to read.
   */
  ipcHandle(COMMAND_CENTER_STREAM_CHANNEL, async ({ sender }, input: unknown) => {
    if (!isMain(BrowserWindow.fromWebContents(sender))) throw new Error('The Command Center is available in the main window.');
    const { path, method, authorization, body } = parseRequest(input);
    const id = (input as { id?: unknown }).id;
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw new Error('Invalid stream id');
    const send = (event: Record<string, unknown>) => {
      if (!sender.isDestroyed()) sender.send(COMMAND_CENTER_STREAM_EVENT, { id, ...event });
    };

    backend ??= startBackend();
    const { origin, credential } = await backend;
    const target = new URL(COMMAND_CENTER_API_PREFIX + path, origin);
    if (!target.pathname.startsWith(COMMAND_CENTER_API_PREFIX + '/')) throw new Error('Invalid API route');
    const headers = new Headers({ [COMMAND_CENTER_DESKTOP_HEADER]: credential, Accept: 'text/event-stream' });
    if (authorization) headers.set('Authorization', authorization);
    if (body !== undefined) headers.set('Content-Type', 'application/json');

    let response: Response;
    const controller = new AbortController();
    streams.set(id, controller);
    try {
      response = await fetch(target, { method, headers, body, redirect: 'error', signal: controller.signal });
    } catch (error) {
      streams.delete(id);
      send({ error: `The workspace backend is unreachable: ${error instanceof Error ? error.message : String(error)}` });
      return { status: 0 };
    }
    if (!response.ok || !response.body) {
      streams.delete(id);
      const text = await response.text().catch(() => '');
      send({ status: response.status, text });
      return { status: response.status };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        send({ chunk: decoder.decode(value, { stream: true }) });
      }
      send({ done: true });
    } catch (error) {
      if (!controller.signal.aborted) send({ error: error instanceof Error ? error.message : String(error) });
    } finally {
      streams.delete(id);
      reader.releaseLock();
    }
    return { status: response.status };
  });

  ipcOn(COMMAND_CENTER_STREAM_CANCEL, (event, id: unknown) => {
    if (!isMain(BrowserWindow.fromWebContents(event.sender))) return;
    if (typeof id === 'string') streams.get(id)?.abort();
  });
}
