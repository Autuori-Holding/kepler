// The drawing of one project: read, saved as it changes, and merged with what others write on it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './apiClient';
import { mergeBoards, readElements, type BoardElement } from './boardModel';

const SAVE_AFTER_MS = 600;
const LOOK_EVERY_MS = 4000;

export function useBoard(projectId: string) {
  const [elements, setElements] = useState<BoardElement[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const current = useRef(elements);
  const base = useRef(elements);
  const version = useRef(0);
  const history = useRef<BoardElement[][]>([]);
  const future = useRef<BoardElement[][]>([]);
  const saving = useRef(false);
  current.current = elements;

  const pull = useCallback(async (): Promise<void> => {
    const board = await api.getBoard(projectId, version.current);
    if (board.content === null) return;
    const remote = readElements(board.content);
    const merged = mergeBoards(base.current, current.current, remote);
    // Nothing of ours to add: what arrived is already saved.
    base.current = JSON.stringify(merged) === JSON.stringify(remote) ? merged : remote;
    version.current = board.version;
    setElements(merged);
  }, [projectId]);

  const push = useCallback(async (): Promise<void> => {
    const sent = current.current;
    if (saving.current || sent === base.current) return;
    saving.current = true;
    try {
      const saved = await api.saveBoard(projectId, { content: { elements: sent }, version: version.current });
      version.current = saved.version;
      base.current = sent;
      setError('');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) await pull().catch(() => undefined);
      else setError(err instanceof Error ? err.message : 'The drawing was not saved.');
    } finally {
      saving.current = false;
    }
  }, [projectId, pull]);

  useEffect(() => {
    let alive = true;
    pull()
      .then(() => alive && setReady(true))
      .catch((err: unknown) => alive && setError(err instanceof Error ? err.message : 'The drawing could not be read.'));
    const timer = setInterval(() => {
      if (document.hidden || saving.current) return;
      if (current.current === base.current) void pull().catch(() => undefined);
      else void push(); // a change made while the last save was on its way
    }, LOOK_EVERY_MS);
    return () => {
      alive = false;
      clearInterval(timer);
      void push();
    };
  }, [pull, push]);

  useEffect(() => {
    if (!ready || elements === base.current) return;
    const timer = setTimeout(() => void push(), SAVE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [elements, ready, push]);

  /** Call before a change the owner may want back. A new change ends what could be redone. */
  const remember = useCallback((): void => {
    history.current = [...history.current.slice(-49), current.current];
    future.current = [];
  }, []);
  const undo = useCallback((): void => {
    const previous = history.current.pop();
    if (!previous) return;
    future.current = [...future.current.slice(-49), current.current];
    setElements(previous);
  }, []);
  const redo = useCallback((): void => {
    const next = future.current.pop();
    if (!next) return;
    history.current = [...history.current.slice(-49), current.current];
    setElements(next);
  }, []);

  /** Reads now when the drawing moved on elsewhere and nothing here is waiting to be saved. */
  const catchUp = useCallback(
    (latest: number): void => {
      if (latest !== version.current && !saving.current && current.current === base.current) void pull().catch(() => undefined);
    },
    [pull],
  );

  return { elements, setElements, ready, error, remember, undo, redo, catchUp };
}
