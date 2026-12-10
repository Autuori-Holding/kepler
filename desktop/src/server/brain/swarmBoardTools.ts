/**
 * The swarm board tools for the Brain, through the MCP server that owns the board.
 *
 * The Brain is a coordinator: it needs to post, read, wait and ask who is in the swarm, and those
 * four operations already have exactly one implementation, `kepler-swarm-board`. Rather than write
 * the board a second time in TypeScript, this starts the server for one call, sends the two JSON-RPC
 * lines a client sends, reads the answer, and lets the process exit when stdin closes.
 *
 * Identity is the process: `--agent` and `--role` say who is calling, and the tool cannot claim to
 * be somebody else because no tool argument carries a name.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { swarmRoot } from '../swarmBoard';

export interface BoardToolCall {
  dir: string;
  agent: string;
  role: 'coordinator' | 'worker' | 'narrator' | 'monitor';
  tool: 'post_message' | 'read_board' | 'swarm_wait' | 'swarm';
  args: Record<string, unknown>;
  timeoutMs?: number;
}

export interface BoardToolResult {
  ok: boolean;
  result: unknown;
  error?: string;
}

/** The first `kepler-swarm-board` that exists, or its name so the OS search path is tried. */
export function boardBinary(): string {
  const explicit = process.env.KEPLER_SWARM_BOARD_BIN?.trim();
  if (explicit) return explicit;
  const cwd = process.cwd();
  for (const base of [cwd, join(cwd, '..'), join(cwd, '..', '..')]) {
    for (const profile of ['debug', 'release']) {
      const candidate = join(base, 'target', profile, 'kepler-swarm-board');
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'kepler-swarm-board';
}

/** The board a Brain turn writes to when nothing says otherwise: one per conversation. */
export function boardDirFor(sessionId?: string): string {
  const configured = process.env.KEPLER_SWARM_DIR?.trim();
  if (configured) return configured;
  return join(swarmRoot(), sessionId?.trim() || 'brain');
}

export function boardAgent(): { agent: string; role: 'coordinator' | 'worker' | 'narrator' | 'monitor' } {
  const agent = process.env.KEPLER_SWARM_AGENT?.trim() || 'coordinator';
  const role = process.env.KEPLER_SWARM_ROLE?.trim();
  if (role === 'worker' || role === 'narrator' || role === 'monitor') return { agent, role };
  return { agent, role: 'coordinator' };
}

export async function callBoardTool(call: BoardToolCall): Promise<BoardToolResult> {
  const binary = boardBinary();
  const timeout = call.timeoutMs ?? 15_000;
  return new Promise((resolve) => {
    const child = spawn(
      binary,
      ['--dir', call.dir, '--agent', call.agent, '--role', call.role],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: BoardToolResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        result: null,
        error: `kepler-swarm-board did not answer in ${Math.round(timeout / 1000)}s`,
      });
    }, timeout);

    child.on('error', (error) => {
      clearTimeout(timer);
      finish({
        ok: false,
        result: null,
        error:
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? `kepler-swarm-board not found (${binary}). Build it with: cargo build -p kepler-swarm-board`
            : error.message,
      });
    });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line) as {
            id?: unknown;
            result?: { content?: Array<{ text?: string }>; isError?: boolean };
            error?: { message?: string };
          };
          if (message.id !== 2) continue;
          clearTimeout(timer);
          child.stdin.end();
          if (message.error) {
            finish({ ok: false, result: null, error: message.error.message ?? 'JSON-RPC error' });
            return;
          }
          const text = message.result?.content?.[0]?.text ?? '';
          let parsed: unknown = text;
          try {
            parsed = JSON.parse(text);
          } catch {
            // a plain text answer is still an answer
          }
          finish({
            ok: !message.result?.isError,
            result: parsed,
            error: message.result?.isError ? text : undefined,
          });
        } catch {
          // a partial line: wait for the rest
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', () => {
      clearTimeout(timer);
      finish({
        ok: false,
        result: null,
        error: stderr.trim() || 'kepler-swarm-board closed without an answer',
      });
    });

    const requests = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kepler-brain' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: call.tool, arguments: call.args } },
    ];
    child.stdin.write(requests.map((line) => JSON.stringify(line)).join('\n') + '\n');
  });
}
