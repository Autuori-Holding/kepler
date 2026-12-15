// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunStreamEvent } from '../../../../shared/runActivity';
import { RunActivityPanel } from './RunActivityPanel';

type Handlers = {
  onEvent?: (event: RunStreamEvent) => void;
  onError?: (message: string) => void;
  onEnd?: () => void;
};

const stream = vi.fn(async (_runId: string, _handlers: Handlers, _signal?: AbortSignal) => undefined);

vi.mock('../apiClient', () => ({
  streamRunEvents: (runId: string, handlers: Handlers, signal?: AbortSignal) => stream(runId, handlers, signal),
}));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  stream.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function handlersOf(call = 0): Handlers {
  return stream.mock.calls[call]?.[1] as Handlers;
}

describe('RunActivityPanel', () => {
  it('draws nothing until a plan has a run', () => {
    act(() => root.render(createElement(RunActivityPanel, {})));
    expect(container.textContent).toBe('');
    expect(stream).not.toHaveBeenCalled();
  });

  it('follows the run and prints each fact once', async () => {
    act(() => root.render(createElement(RunActivityPanel, { runId: 'run-123' })));
    expect(stream).toHaveBeenCalledWith('run-123', expect.anything(), expect.anything());
    expect(container.textContent).toContain('Waiting for the first worker');

    await act(async () => {
      handlersOf().onEvent?.({ id: 1, kind: 'swarm_event', agent: 'worker-a', payload: { type: 'task_started', task_id: '4f21c8a0-1111' } });
      handlersOf().onEvent?.({ id: 2, kind: 'evidence', payload: { passed: true, commands: ['pnpm test'], exit_codes: [0] } });
      handlersOf().onEvent?.({ id: 2, kind: 'evidence', payload: { passed: true, commands: ['pnpm test'], exit_codes: [0] } });
    });

    const lines = container.querySelectorAll('.kp-run-activity-line');
    expect(Array.from(lines).map((line) => line.textContent)).toEqual([
      'Worker started4f21c8a0 · worker-a',
      'Evidence passedpnpm test · exit 0',
    ]);
    expect(container.textContent).toContain('Live');
  });

  it('stops saying live and closes the stream when the run reports its end', async () => {
    act(() => root.render(createElement(RunActivityPanel, { runId: 'run-123' })));
    const signal = stream.mock.calls[0]?.[2] as AbortSignal;
    expect(signal.aborted).toBe(false);
    await act(async () => {
      handlersOf().onEvent?.({ id: 1, kind: 'run_finished', payload: { status: 'done', cost_usd: 0.5 } });
    });
    expect(container.textContent).toContain('Run finished');
    expect(container.textContent).not.toContain('Live');
    expect(signal.aborted).toBe(true);
  });

  it('draws a waterfall from timed worker spans', async () => {
    act(() => root.render(createElement(RunActivityPanel, { runId: 'run-123' })));
    await act(async () => {
      handlersOf().onEvent?.({ id: 1, kind: 'swarm_event', agent: 'worker-a', created_at: '2026-12-15T10:00:00.000Z', payload: { type: 'task_started', task_id: 'aaaaaaaa-1111' } });
      handlersOf().onEvent?.({ id: 2, kind: 'swarm_event', agent: 'worker-b', created_at: '2026-12-15T10:00:02.000Z', payload: { type: 'task_started', task_id: 'bbbbbbbb-2222' } });
      handlersOf().onEvent?.({ id: 3, kind: 'evidence', created_at: '2026-12-15T10:00:05.000Z', payload: { task_id: 'aaaaaaaa-1111', passed: true, commands: ['pnpm test'], exit_codes: [0] } });
      handlersOf().onEvent?.({ id: 4, kind: 'task_dispatched', created_at: '2026-12-15T10:00:08.000Z', payload: { task_id: 'aaaaaaaa-1111', status: 'done' } });
      handlersOf().onEvent?.({ id: 5, kind: 'task_dispatched', created_at: '2026-12-15T10:00:20.000Z', payload: { task_id: 'bbbbbbbb-2222', status: 'failed' } });
    });

    const bars = container.querySelectorAll('.kp-waterfall-bar');
    expect(bars.length).toBe(2);
    expect(bars[0].getAttribute('data-tone')).toBe('ok');
    expect(bars[1].getAttribute('data-tone')).toBe('fail');
    expect(container.querySelectorAll('.kp-waterfall-marker').length).toBe(1);
    const chart = container.querySelector('.kp-waterfall');
    expect(chart?.getAttribute('aria-label')).toContain('2 workers');
    expect(container.textContent).toContain('1 failed');
    // The line list remains the readable record under the chart.
    expect(container.textContent).toContain('Worker started');
    expect(container.textContent).toContain('Evidence passed');
  });
});
