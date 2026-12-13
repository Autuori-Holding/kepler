import type { ChatModelAdapter, TextMessagePart, ToolCallMessagePart } from '@assistant-ui/react';
import { api, apiBase, authorizedHeaders } from './client';
import type { AgentSessionEventRecord, AgentSessionRecord } from './types';

/**
 * One turn of the chat is one agent session: the CLI process runs, its stdout
 * streams back, the process exits. The runner never reuses a session, so the
 * adapter spawns a new session per user message.
 */
export type AgentChatOptions = {
  agentId: string;
  workingDirectory?: string | null;
  usePty?: boolean;
  /** Ceiling on a session that stops sending bytes, so a hung CLI ends the turn. */
  idleTimeoutMs?: number;
};

export type SseBlock = { event: string; data: string };

/**
 * Splits a chunked SSE body into blocks. The body is split on a blank line, so
 * a partial block at the end of the buffer stays there until the rest arrives.
 */
export function parseSseBlocks(buffer: string): { blocks: SseBlock[]; rest: string } {
  const blocks: SseBlock[] = [];
  let rest = buffer;
  while (true) {
    const boundary = rest.indexOf('\n\n');
    if (boundary < 0) break;
    const raw = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    if (!raw.trim()) continue;
    let event = 'message';
    const dataLines: string[] = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith('event:')) {
        event = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trim());
      }
    }
    blocks.push({ event, data: dataLines.join('\n') });
  }
  return { blocks, rest };
}

type SessionEventPayload = {
  event_name?: string;
  timestamp?: string;
  native_session_id?: string | null;
  payload?: Record<string, unknown>;
};

type ToolCallEntry = {
  part: ToolCallMessagePart;
};

export type SessionContent = {
  text: string;
  tools: ToolCallMessagePart[];
};

/**
 * The accumulator that turns the control plane's session events into the
 * content a chat message shows. Each yield replaces the previous content, so
 * the state is cumulative: one text part plus one part per tool call.
 */
export class SessionContentBuilder {
  private text = '';
  private tools: ToolCallEntry[] = [];
  private nextToolId = 0;

  content(): (TextMessagePart | ToolCallMessagePart)[] {
    const parts: (TextMessagePart | ToolCallMessagePart)[] = [{ type: 'text', text: this.text }];
    for (const entry of this.tools) {
      parts.push(entry.part);
    }
    return parts;
  }

  snapshot(): SessionContent {
    return { text: this.text, tools: this.tools.map((entry) => entry.part) };
  }

  handle(event: AgentSessionEventRecord): void {
    if (event.stream === 'meta') return;
    if (event.stream !== 'stdout') return;
    const payload = event.payload as SessionEventPayload | null;
    if (!payload) return;

    const action = payload.payload ?? {};
    switch (payload.event_name) {
      case 'Output':
        this.text += typeof action.chunk === 'string' ? action.chunk : '';
        return;
      case 'Message':
      case 'Structured':
        if (typeof action.text === 'string') this.text += action.text;
        return;
      case 'Error':
        this.text += `\n\n[error] ${String(action.message ?? action.error ?? 'agent error')}`;
        return;
      case 'ToolUse':
        this.openTool(action);
        return;
      case 'ToolResult':
        this.closeTool(action);
        return;
      case 'Diff':
        this.appendDiff(action);
        return;
      case 'Action':
      case 'Metadata':
        if (typeof action.text === 'string') this.text += action.text;
        return;
      case 'Thinking':
        return;
      default:
        return;
    }
  }

  private openTool(action: Record<string, unknown>): void {
    const toolUseId = typeof action.tool_use_id === 'string' ? action.tool_use_id : null;
    const id = toolUseId ?? `tool-${this.nextToolId++}`;
    const name = typeof action.tool_name === 'string' ? action.tool_name : 'tool';
    const input = action.input && typeof action.input === 'object' && !Array.isArray(action.input)
      ? (action.input as Record<string, unknown>)
      : {};
    this.tools.push({
      part: {
        type: 'tool-call',
        toolCallId: id,
        toolName: name,
        args: input,
        argsText: JSON.stringify(input),
        result: undefined,
      },
    });
  }

  private closeTool(action: Record<string, unknown>): void {
    const id = typeof action.tool_use_id === 'string' ? action.tool_use_id : null;
    if (!id) return;
    const entry = this.tools.find((candidate) => candidate.part.toolCallId === id);
    if (!entry) return;
    entry.part = { ...entry.part, result: action, isError: action.is_error === true };
  }

  private appendDiff(action: Record<string, unknown>): void {
    const path = typeof action.file_path === 'string' ? action.file_path : 'file';
    const added = typeof action.additions === 'number' ? action.additions : 0;
    const deleted = typeof action.deletions === 'number' ? action.deletions : 0;
    const diff = typeof action.diff === 'string' ? truncate(action.diff) : '';
    this.text += `\n\n[diff ${path} +${added} -${deleted}]\n\`\`\`diff\n${diff}\n\`\`\`\n`;
  }

  finish(session: AgentSessionRecord): void {
    this.text += `\n\n[session ${session.status}, exit ${session.exit_code ?? 'n/a'}]`;
  }
}

function truncate(text: string, limit = 6000): string {
  return text.length > limit ? `${text.slice(0, limit)}\n… truncated` : text;
}

type ChatMessage = {
  role: string;
  content: readonly unknown[];
};

function lastUserPrompt(messages: readonly ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'user') continue;
    const text = message.content
      .map((part) =>
        typeof part === 'object' && part !== null && 'text' in part
          ? String((part as { text: unknown }).text)
          : '',
      )
      .join('');
    if (text.trim()) return text;
  }
  return '';
}

async function interrupt(sessionId: string): Promise<void> {
  try {
    await api.interruptAgentSession(sessionId);
  } catch {
    // The session already ended: nothing to interrupt.
  }
}

/**
 * The chat adapter. One message spawns one agent session and streams its
 * stdout; the turn ends when the process exits, the caller stops it, or the
 * idle ceiling is reached.
 */
export function createAgentChatAdapter(options: AgentChatOptions): ChatModelAdapter {
  const idleTimeoutMs = options.idleTimeoutMs ?? 600_000;

  return {
    async *run({ messages, abortSignal }) {
      const prompt = lastUserPrompt(messages);
      if (!prompt) {
        throw new Error('Nothing to send: the last message has no text.');
      }

      const session = await api.spawnAgentSession({
        agent_id: options.agentId,
        prompt,
        working_directory: options.workingDirectory ?? undefined,
        use_pty: options.usePty,
      });

      const builder = new SessionContentBuilder();
      yield { content: builder.content() };

      const stopped = new AbortController();
      const onAbort = () => {
        stopped.abort(new Error('The turn was stopped.'));
        void interrupt(session.id);
      };
      abortSignal.addEventListener('abort', onAbort, { once: true });

      let lastByteAt = Date.now();

      try {
        const response = await fetch(`${apiBase()}/api/v1/agents/sessions/${session.id}/stream`, {
          headers: authorizedHeaders(),
          signal: stopped.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`The session stream failed with status ${response.status}.`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const { blocks, rest } = parseSseBlocks(buffer);
          buffer = rest;
          for (const block of blocks) {
            if (block.event !== 'agent_output') continue;
            let event: AgentSessionEventRecord;
            try {
              event = JSON.parse(block.data) as AgentSessionEventRecord;
            } catch {
              continue;
            }
            builder.handle(event);
          }
          lastByteAt = Date.now();
          yield { content: builder.content() };

          if (Date.now() - lastByteAt > idleTimeoutMs) {
            void interrupt(session.id);
            throw new Error(
              `The agent session sent nothing for ${Math.round(idleTimeoutMs / 60000)} minutes.`,
            );
          }
        }

        builder.finish(session);
        yield { content: builder.content() };
      } finally {
        abortSignal.removeEventListener('abort', onAbort);
      }
    },
  };
}